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
    { shell: '/bin/bash' },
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
    const self = await one.selfRecovery(one.events.length, { quiet: 45_000, limit });
    attempts.push({ attempt: 'by itself', ...(self ? pick(self) : { type: 'nothing' }) });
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

await mkdir(home, { recursive: true });
log({
  virtualization: await sh(
    '(sysctl kern.hv_support hw.model machdep.cpu.brand_string 2>&1 || true); sw_vers -productVersion; df -h / | tail -1',
  ),
});
const first = await open('first');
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
  result: ready && same(markers) ? 'repaired' : 'stuck',
  seconds: first.seconds + second.seconds,
  attempts: [first.attempts, second.attempts],
  markers: [firstMarkers, markers],
  timeline: [first.timeline, second.timeline],
});
