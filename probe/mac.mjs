import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { App, execute, log, pick, report, same, sh } from './lib.mjs';

const home = process.env.PROBE_WORK;
const data = join(home, 'profile');
const assets = process.env.PROBE_ASSETS;
const platform = `mac ${process.arch}`;
const marker = 'synthetic-marker';
const app = (label) =>
  new App({ label, env: { HOME: home, PROBE_DATA: data, NOD_RUNTIME_ASSETS: assets } });
const kill = async () => {
  await execute('pkill', ['-KILL', '-f', `${home}/`]).catch(() => {});
  await delay(1000);
};
const instances = async () => {
  const found = [];
  for (const name of await readdir(join(home, '.nod-desktop')).catch(() => [])) {
    const path = join(home, '.nod-desktop', name, 'nod');
    const files = await readdir(path).catch(() => []);
    const disk = files.includes('disk')
      ? 'disk'
      : files.includes('image')
        ? 'image'
        : files.find((file) => /disk/.test(file));
    const metadata = disk && (await stat(join(path, disk)));
    found.push({ name, files, disk: metadata && `${disk}:${metadata.ino}:${metadata.size}` });
  }
  return found;
};
const logs = async () =>
  sh(
    `for f in ${home}/.nod-desktop/*/nod/{ha.stderr.log,serial*.log}; do [ -f "$f" ] && { echo "== $(basename "$f")"; tail -c 1500 "$f"; }; done; true`,
  ).catch((error) => error.message);
const timeline = (events) => {
  const marks = {};
  for (const event of events)
    if (['status', 'ready', 'database', 'chat'].includes(event.type))
      marks[event.message ?? event.type] ??= Math.round(event.ms / 100) / 10;
  return marks;
};
async function open(label, { limit = 900_000, again = true } = {}) {
  const started = Date.now();
  const one = app(label);
  const attempts = [{ attempt: 'open', ...pick(await one.outcome(0, limit)) }];
  const details = one.events.findLast((event) => event.type === 'error')?.details;
  if (attempts[0].type === 'error' && again) {
    const failed = one.events.length;
    const self = await one.selfRecovery(failed, { limit });
    attempts.push({
      attempt: 'by itself',
      ...(self ? pick(self) : { type: 'nothing' }),
      ...one.tries(failed),
    });
    const from = one.events.length;
    if (self?.type !== 'ready') {
      await one.send('retry');
      attempts.push({ attempt: 'try again', ...pick(await one.outcome(from, limit)) });
    }
  }
  return {
    one,
    attempts,
    details,
    chat: one.events.some((event) => event.type === 'chat'),
    timeline: timeline(one.events),
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

const lima = async (args, input = '', timeout = 60_000) => {
  const [name] = await readdir(join(home, '.nod-desktop'));
  const child = execute(join(assets, 'lima/bin/limactl'), args, {
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: home,
      LIMA_HOME: join(home, '.nod-desktop', name),
    },
  });
  child.child.stdin.end(input);
  return (await child).stdout.trim();
};
const guest = (script, timeout) =>
  lima(['shell', 'nod', 'sudo', 'bash', '-uo', 'pipefail', '-s'], script, timeout);
async function loadByHand() {
  const seconds = {};
  const samples = [];
  log({
    started: (
      await lima(['start', '--tty=false', 'nod'], '', 900_000).catch((error) => error.message)
    ).slice(-200),
  });
  let done = false;
  const sampling = (async () => {
    while (!done) {
      samples.push(
        await guest(
          `cut -d' ' -f1-3 /proc/loadavg; vmstat 5 2 | tail -1; df -BM --output=used / | tail -1; ps -eo pcpu,comm --sort=-pcpu | sed -n 2,4p; grep -m1 'model name' /proc/cpuinfo; nproc`,
          40_000,
        ).then(
          (value) => value.replace(/\s+/g, ' '),
          (error) => error.message.slice(-160),
        ),
      );
      await delay(60_000);
    }
  })();
  for (const image of ['workspace', 'browser']) {
    const started = Date.now();
    const output = await guest(
      `/usr/local/bin/docker load --input /opt/nod-assets/images/${image}.tar.zst 2>&1 | tail -2; dd if=/opt/nod-assets/images/${image}.tar.zst of=/dev/null bs=1M 2>&1 | tail -1`,
      45 * 60_000,
    ).catch((error) => error.message.slice(-300));
    seconds[image] = Math.round((Date.now() - started) / 1000);
    log({ image, seconds: seconds[image], output, samples: samples.splice(0) });
  }
  done = true;
  await sampling;
  await lima(['stop', '--tty=false', 'nod'], '', 120_000).catch((error) =>
    log({ stop: error.message.slice(-300) }),
  );
  return seconds;
}

await mkdir(home, { recursive: true });
log({
  virtualization: await sh(
    '(sysctl kern.hv_support hw.model machdep.cpu.brand_string 2>&1 || true); sw_vers -productVersion; df -h / | tail -1',
  ),
});
const first = await open('first', { again: process.arch === 'arm64' });
let loadedByHand;
if (process.arch === 'x64' && first.attempts[0].step === 'workspace') {
  loadedByHand = await loadByHand();
  const from = first.one.events.length;
  await first.one.send('retry');
  first.attempts.push({
    attempt: 'try again after the images were loaded by hand',
    ...pick(await first.one.outcome(from, 900_000)),
  });
}
log({ instances: await instances(), logs: await logs() });
if (first.attempts.at(-1).type !== 'ready') {
  const error = first.attempts[0];
  report({
    id: process.arch === 'arm64' ? 'V9' : 'H6',
    row: process.arch === 'arm64' ? 'V9' : 'H6',
    platform,
    fault:
      process.arch === 'arm64'
        ? 'a Mac that cannot run virtual machines'
        : 'none: first start on a hosted Intel Mac',
    result:
      process.arch === 'arm64' && error.code && first.chat
        ? 'named'
        : process.arch === 'arm64'
          ? 'stuck'
          : 'not-run',
    chatWorked: first.chat,
    seconds: first.seconds,
    attempts: first.attempts,
    details: first.details,
    timeline: first.timeline,
  });
  await first.one.close();
  await kill();
  if (process.arch !== 'arm64') process.exit(0);
  const state = join(data, 'desktop-runtime/state.json');
  const configuration = () => sh(`ls ${home}/.nod-desktop/*/nod/lima.yaml`);
  const finished = JSON.parse(await readFile(state, 'utf8'));
  finished.initializing = false;
  await writeFile(state, JSON.stringify(finished));
  const saved = `${home}-saved`;
  await sh(`rm -rf ${saved}; cp -Rpc ${home} ${saved} || cp -Rp ${home} ${saved}`);
  const cases = [
    ['none', 'none: a computer that counts as finished', async () => {}],
    ['state-empty', 'desktop-runtime/state.json empty', () => writeFile(state, '')],
    ['state-invalid', 'desktop-runtime/state.json cut', () => writeFile(state, '{"version":1,')],
    ['state-missing', 'desktop-runtime/state.json missing', () => rm(state)],
    ['lima-empty', 'lima.yaml empty', async () => writeFile(await configuration(), '')],
    ['lima-invalid', 'lima.yaml cut', async () => writeFile(await configuration(), '{ "minimum')],
    ['lima-missing', 'lima.yaml missing', async () => rm(await configuration())],
  ];
  for (const [name, fault, inject] of cases) {
    await kill();
    await sh(`rm -rf ${home}; cp -Rpc ${saved} ${home} || cp -Rp ${saved} ${home}`);
    const before = await instances();
    try {
      await inject();
      const run = await open(name, { limit: 420_000, again: false });
      await run.one.close();
      const after = await instances();
      const reached = run.attempts[0].step === 'start';
      const sameDisk = after.some((item) => item.disk && item.disk === before[0]?.disk);
      report({
        id: `V1-mac-${name}`,
        row: 'V1',
        platform,
        fault,
        result: reached && sameDisk && after.length === 1 ? 'repaired' : 'stuck',
        reachedTheVirtualMachineStart: reached,
        sameDisk,
        computers: after.length,
        before,
        after,
        seconds: run.seconds,
        attempts: run.attempts,
      });
    } catch (error) {
      report({
        id: `V1-mac-${name}`,
        row: 'V1',
        platform,
        fault,
        result: 'harness',
        error: error.message.slice(-800),
      });
    }
  }
  process.exit(0);
}
await first.one.send('mark', { value: marker });
const firstMarkers = await first.one.send('check', { value: marker });
await first.one.close();
const second = await open('second');
const ready = second.attempts.at(-1).type === 'ready';
const markers = ready ? await second.one.send('check', { value: marker }) : undefined;
await second.one.close();
report({
  id: 'H6',
  row: 'H6',
  platform,
  fault: 'none: first and second start on a hosted Intel Mac',
  result: ready && same(markers) && !loadedByHand ? 'repaired' : 'stuck',
  loadedByHand,
  seconds: first.seconds + second.seconds,
  attempts: [first.attempts, second.attempts],
  markers: [firstMarkers, markers],
  timeline: [first.timeline, second.timeline],
});
if (!ready) process.exit(0);
await kill();
const saved = `${home}-saved`;
await sh(`rm -rf ${saved}; cp -Rpc ${home} ${saved}`);
const state = join(data, 'desktop-runtime/state.json');
const running = async (script) => {
  const { one, attempts } = await open('inject', { again: false });
  if (attempts[0].type !== 'ready') throw new Error(`Not ready: ${JSON.stringify(attempts)}`);
  await guest(script);
};
const cases = [
  ['K2-mac-idle-power', 'K2', 'everything killed while ready', () => running('true')],
  ['V1-mac-state-empty', 'V1', 'desktop-runtime/state.json empty', () => writeFile(state, '')],
  [
    'V1-mac-lima-missing',
    'V1',
    'lima.yaml missing',
    async () => rm(await sh(`ls ${home}/.nod-desktop/*/nod/lima.yaml`)),
  ],
  [
    'V4-mac-error',
    'V4',
    'filesystem error made the guest root read-only, then the computer stopped',
    () =>
      running(`device=$(basename $(findmnt -no SOURCE /))
bash -c 'exec 9>/var/tmp/probe-open; rm /var/tmp/probe-open; echo held >&9; exec sleep 300' >/dev/null 2>&1 </dev/null &
sleep 1; sync; echo 1 > /sys/fs/ext4/$device/trigger_fs_error; sleep 1`),
  ],
];
for (const [id, row, fault, inject] of cases) {
  const base = { id, row, platform, fault };
  await kill();
  await sh(`rm -rf ${home}; cp -Rpc ${saved} ${home}`);
  try {
    await inject();
    await kill();
    const run = await open(id, { limit: 420_000 });
    const good = run.attempts.at(-1).type === 'ready';
    const kept = good ? await run.one.send('check', { value: marker }) : undefined;
    await run.one.close();
    log({ id, logs: await logs() });
    report({
      ...base,
      result: !good ? 'stuck' : same(kept) ? 'repaired' : 'data-lost',
      seconds: run.seconds,
      attempts: run.attempts,
      markers: kept,
    });
  } catch (error) {
    report({ ...base, result: 'harness', error: error.message.slice(-800) });
  }
}
process.exit(0);
