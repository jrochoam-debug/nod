import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { limited, log, pick, root, same, sh } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const docker = '/usr/local/bin/docker';
const names = `
workspace=$(${docker} ps -a --format '{{.Names}}' | grep ^nod-workspace-)
browser=$(${docker} ps -a --format '{{.Names}}' | grep ^nod-browser-)
image=$(${docker} inspect -f '{{.Image}}' $workspace)`;
const noImages = `${names}
${docker} rm -f $workspace $browser >/dev/null
${docker} image rm -f $(${docker} image ls -q --no-trunc | sort -u) >/dev/null
sync; fstrim / || true`;
const state = (ctx) => join(ctx.control, 'state.json');
const lima = async (ctx) => join(await ctx.instance(), 'lima.yaml');
const session = async (ctx, script, power = false, options = {}) => {
  const app = ctx.app('inject', options);
  const ready = await app.outcome();
  if (ready.type !== 'ready')
    throw new Error(`The computer was not ready before the fault: ${JSON.stringify(pick(ready))}`);
  log({ injected: (await ctx.guest(script)).slice(-600) });
  if (!power) await app.close();
  await ctx.powerLoss();
};
const oldSession = async (ctx, script) => {
  const current = ctx.current;
  const code = process.env.PROBE_OLD_CODE_DIR;
  ctx.current = ctx.old;
  try {
    await session(ctx, script, true, { version: ctx.old, code, env: { PROBE_RESOURCES: code } });
  } finally {
    ctx.current = current;
  }
};
const filesystemError = `
device=$(basename $(findmnt -no SOURCE /))
bash -c 'exec 9>/var/tmp/probe-open; rm /var/tmp/probe-open; echo held >&9; exec sleep 300' >/dev/null 2>&1 </dev/null &
sleep 1; sync
echo 1 > /sys/fs/ext4/$device/trigger_fs_error || true
sleep 1; grep ' / ' /proc/mounts; dmesg | grep EXT4 | tail -3`;
const space = (event) =>
  Boolean(event.code) && (event.reason === 'no-space' || /STORAGE|SPACE|DISK/.test(event.code));
const network = (kind, failures) => async (ctx) => ({
  env: {
    PROBE_RESOURCES: await ctx.release(ctx.current),
    PROBE_PACK: ctx.pack(ctx.current),
    PROBE_NETWORK: kind,
    ...(failures ? { PROBE_NETWORK_FAILURES: String(failures) } : {}),
    NOD_RUNTIME_ASSETS: '',
  },
});
const online = (ctx, app) => app.send('network', { fault: '' });
const killAt =
  (message, kind, wait = 0) =>
  async (ctx) => {
    const app = ctx.app(`kill-at-${message}`);
    const reached = await app.until(
      (event) =>
        event.type === 'error' ||
        event.type === 'exit' ||
        (message === 'ready' ? event.type === 'ready' : event.message?.startsWith(message)),
      0,
      600_000,
    );
    if (['error', 'exit', 'limit'].includes(reached.type))
      throw new Error(`The kill point was not reached: ${JSON.stringify(reached)}`);
    await delay(wait);
    app.child.kill('SIGKILL');
    if (kind === 'power') await ctx.powerLoss();
    else await delay(1500);
    log({
      killedAt: message,
      kind,
      left: await sh(`pgrep -fa '/probe/home' | cut -c1-90 || true`),
    });
  };
const kill = (id, base, message, kind, wait) => ({
  id: `K2-${id}`,
  row: 'K2',
  base,
  fresh: base === 'empty',
  watch: base === 'finished',
  fault: `${base === 'empty' ? 'first setup' : 'finished computer'}: ${kind === 'power' ? 'everything killed' : 'only the app killed'} at "${message}"${wait ? ` + ${wait / 1000} s` : ''}`,
  inject: killAt(message, kind, wait),
});

export const faults = [
  {
    id: 'V1-state-empty',
    row: 'V1',
    fault: 'desktop-runtime/state.json empty',
    inject: (ctx) => writeFile(state(ctx), ''),
  },
  {
    id: 'V1-state-invalid',
    row: 'V1',
    fault: 'desktop-runtime/state.json cut',
    inject: (ctx) => writeFile(state(ctx), '{"version":1,'),
  },
  {
    id: 'V1-state-missing',
    row: 'V1',
    fault: 'desktop-runtime/state.json missing',
    inject: (ctx) => rm(state(ctx)),
  },
  {
    id: 'V1-lima-empty',
    row: 'V1',
    fault: 'lima.yaml empty',
    inject: async (ctx) => writeFile(await lima(ctx), ''),
  },
  {
    id: 'V1-lima-invalid',
    row: 'V1',
    fault: 'lima.yaml cut',
    inject: async (ctx) => {
      const path = await lima(ctx);
      await writeFile(path, (await readFile(path, 'utf8')).slice(0, 300));
    },
  },
  {
    id: 'V1-lima-missing',
    row: 'V1',
    fault: 'lima.yaml missing',
    inject: async (ctx) => rm(await lima(ctx)),
  },
  {
    id: 'V1-home-moved',
    row: 'V1',
    fault: 'home folder renamed',
    inject: async (ctx) => {
      await rename('/probe/home', '/probe/home-moved');
      ctx.home = '/probe/home-moved';
    },
  },
  {
    id: 'V2',
    row: 'V2',
    base: 'old',
    fault: 'guest disk filled to 200 MB free, then the runtime pack changes',
    limit: 900,
    inject: async (ctx) =>
      log({
        guest: await ctx.offline(
          `free=$(df --output=avail -B1 $G | tail -1); fallocate -l $((free - 200*1024*1024)) $G/var/probe-filler; df -BM $G | tail -1`,
        ),
      }),
  },
  {
    id: 'V3-load',
    row: 'V3',
    fault: 'host volume fills during an image load, then space is freed',
    limit: 900,
    named: space,
    inject: (ctx) => session(ctx, noImages),
    during: async (ctx, app) => {
      await app.until(
        (event) => event.message?.startsWith('Preparing your workspace') || event.type === 'error',
        0,
        400_000,
      );
      await delay(8000);
      log({ filled: await ctx.filler(20 * 1024 ** 2) });
    },
    cure: (ctx) => ctx.unfill(),
  },
  {
    id: 'V3-start',
    row: 'V3',
    fault: 'host volume full before the start, then space is freed',
    limit: 900,
    named: space,
    inject: async (ctx) => log({ filled: await ctx.filler(1024 ** 2) }),
    cure: (ctx) => ctx.unfill(),
  },
  {
    id: 'V4-init',
    row: 'V4',
    fault: 'guest root filesystem without systemd',
    reopen: false,
    inject: (ctx) => ctx.offline('mv $G/usr/lib/systemd $G/usr/lib/systemd.gone'),
  },
  {
    id: 'V4-superblock',
    row: 'V4',
    fault: 'guest root filesystem superblock zeroed',
    reopen: false,
    inject: (ctx) =>
      ctx.offline(
        'umount $G; dd if=/dev/zero of=$PART bs=1024 seek=1 count=1 conv=notrunc status=none',
      ),
  },
  {
    id: 'V4-ssh',
    row: 'V4',
    fault: 'SSH and network masked in the guest',
    reopen: false,
    inject: (ctx) =>
      ctx.offline(
        'for unit in ssh.service ssh.socket systemd-networkd.service systemd-networkd.socket; do ln -sf /dev/null $G/etc/systemd/system/$unit; done',
      ),
  },
  {
    id: 'V4-error',
    row: 'V4',
    fault: 'filesystem error made the guest root read-only, then the computer stopped',
    reopen: false,
    inject: (ctx) => session(ctx, filesystemError, true),
  },
  {
    id: 'V4-error-old',
    row: 'V4',
    base: 'old',
    limit: 900,
    reopen: false,
    fault: 'the same filesystem error in a computer that only an older release has started',
    inject: (ctx) => oldSession(ctx, filesystemError),
  },
  {
    id: 'V4-once',
    row: 'V4',
    fault: 'the first boot hangs, the next one works',
    during: async () =>
      root(
        `for i in $(seq 600); do pid=$(pgrep -f '^[^ ]*qemu-system.*/probe/home' | head -1) && break; sleep 0.2; done; sleep 2; kill -STOP $pid`,
      ),
  },
  {
    id: 'V5-layer-browser',
    row: 'V5',
    fault: 'browser image files emptied',
    inject: (ctx) =>
      ctx
        .offline(
          `find $G/var/lib/docker/overlay2 -path '*/diff/app/*.mjs' -type f -print -exec truncate -s 0 {} +`,
        )
        .then((files) => log({ files })),
  },
  {
    id: 'V5-layer-workspace',
    row: 'V5',
    fault: 'workspace image program cut',
    inject: (ctx) =>
      ctx
        .offline(
          `find $G/var/lib/docker/overlay2 -path '*/diff/usr/bin/sleep' -type f -print -exec truncate -s 4096 {} +`,
        )
        .then((files) => log({ files })),
  },
  {
    id: 'V5-image',
    row: 'V5',
    fault: 'containers and images removed',
    inject: (ctx) => session(ctx, noImages),
  },
  {
    id: 'V5-diffid',
    row: 'V5',
    fault: 'image records lost and a kept layer has a wrong diff ID',
    inject: (ctx) =>
      ctx.offline(
        `D=$G/var/lib/docker/image/overlay2; for layer in $D/layerdb/sha256/*/; do [ -e $layer/parent ] || printf 'sha256:%064d' 1 > $layer/diff; done; rm -f $D/imagedb/content/sha256/*`,
      ),
  },
  {
    id: 'V5-network',
    row: 'V5',
    fault: 'workspace network has another subnet',
    inject: (ctx) =>
      session(
        ctx,
        `${names}
network=$(${docker} network ls --format '{{.Name}}' | grep ^nod-workspace-)
${docker} rm -f $workspace >/dev/null; ${docker} network rm $network >/dev/null
${docker} network create --driver bridge --subnet 172.31.90.0/24 --opt com.docker.network.bridge.name=nod-workspace --opt com.docker.network.bridge.enable_icc=false $network`,
      ),
  },
  {
    id: 'V5-label',
    row: 'V5',
    fault: 'workspace container without its label',
    inject: (ctx) =>
      session(
        ctx,
        `${names}
${docker} rm -f $workspace >/dev/null; ${docker} run -d --name $workspace --volume $workspace:/workspace --entrypoint /usr/bin/sleep $image infinity`,
      ),
  },
  {
    id: 'V5-volume',
    row: 'V5',
    fault: 'workspace container without its volume',
    inject: (ctx) =>
      session(
        ctx,
        `${names}
${docker} rm -f $workspace >/dev/null; ${docker} run -d --name $workspace --label dev.nod.desktop.experiment=true --entrypoint /usr/bin/sleep $image infinity`,
      ),
  },
  {
    id: 'V6-store',
    row: 'V6',
    fault: 'Docker store overwritten outside volumes',
    reopen: false,
    inject: (ctx) =>
      ctx.offline(
        `cd $G/var/lib/docker; find image network buildkit containers -type f -size -8M | while read -r file; do head -c $(stat -c %s "$file") /dev/urandom > "$file"; done; cd /`,
      ),
  },
  {
    id: 'V6-config',
    row: 'V6',
    fault: 'invalid daemon.json',
    inject: (ctx) => ctx.offline(`echo '{ broken' > $G/etc/docker/daemon.json`),
  },
  {
    id: 'V6-masked',
    row: 'V6',
    fault: 'Docker service masked',
    reopen: false,
    limit: 900,
    inject: (ctx) => ctx.offline('ln -sf /dev/null $G/etc/systemd/system/nod-docker.service'),
  },
  {
    id: 'V6-volumes',
    row: 'V6',
    fault: 'Docker volume records overwritten, volume files intact',
    reopen: false,
    limit: 900,
    inject: (ctx) =>
      ctx.offline('head -c 32768 /dev/urandom > $G/var/lib/docker/volumes/metadata.db'),
  },
  {
    id: 'V7',
    row: 'V7',
    base: 'empty',
    fresh: true,
    fault: 'copy_file_range returns EINVAL',
    options: () => ({ wrap: ['python3', '-I', join(here, 'no-copy-file-range.py')] }),
  },
  {
    id: 'N1-offline',
    row: 'N1',
    base: 'empty',
    fresh: true,
    fault: 'offline at launch, then online',
    options: network('offline'),
    cure: online,
    named: (event) => Boolean(event.code),
  },
  {
    id: 'N1-403',
    row: 'N1',
    base: 'empty',
    fresh: true,
    fault: 'download refused with HTTP 403, then allowed',
    options: network('403'),
    cure: online,
    named: (event) => Boolean(event.code),
  },
  {
    id: 'N1-503',
    row: 'N1',
    base: 'empty',
    fresh: true,
    fault: 'HTTP 503 twice',
    options: network('503', 2),
  },
  {
    id: 'N1-cut',
    row: 'N1',
    base: 'empty',
    fresh: true,
    fault: 'download cut at 50% once',
    options: network('cut', 1),
  },
  {
    id: 'N1-stall',
    row: 'N1',
    base: 'empty',
    fresh: true,
    fault: 'download stops sending data once',
    limit: 900,
    options: network('stall', 1),
  },
  kill('first-create', 'empty', 'Preparing your private computer', 'crash', 1500),
  kill('first-boot', 'empty', 'Starting your private computer', 'power', 25_000),
  kill('first-storage', 'empty', 'Preparing secure storage', 'crash', 0),
  kill('first-load', 'empty', 'Preparing your workspace', 'power', 15_000),
  kill('first-browser', 'empty', 'Preparing your browser', 'power', 2000),
  kill('boot', 'finished', 'Starting your private computer', 'crash', 10_000),
  kill('storage', 'finished', 'Preparing secure storage', 'power', 0),
  kill('browser', 'finished', 'Preparing your browser', 'crash', 500),
  kill('idle-power', 'finished', 'ready', 'power', 3000),
  kill('idle-crash', 'finished', 'ready', 'crash', 3000),
  {
    id: 'H5-old',
    row: 'H5',
    base: 'old',
    limit: 900,
    fault: 'older release with the database on the host, then this commit',
    inject: () => {},
  },
  {
    id: 'H5-legacy',
    row: 'H5',
    base: 'legacy',
    limit: 900,
    fault: 'release with the database inside the computer, then this commit',
    inject: () => {},
  },
  {
    id: 'C1-rules',
    row: 'C1',
    base: 'legacy',
    limit: 900,
    fault: 'data still inside the computer, old database without network rules',
    inject: async (ctx) =>
      log({
        rules: await ctx.offline(
          `file=$(ls $G/var/lib/docker/volumes/nod-postgres-*/_data/pg_hba.conf); sed -i '/^host all all all/d' $file; grep -v '^#' $file | sed '/^$/d'`,
        ),
      }),
  },
  {
    id: 'C1-boot',
    row: 'C1',
    base: 'legacy',
    reopen: false,
    fault: 'data still inside the computer, and it does not boot',
    inject: (ctx) => ctx.offline('mv $G/usr/lib/systemd $G/usr/lib/systemd.gone'),
  },
  {
    id: 'S3',
    row: 'S3',
    base: 'old',
    limit: Number(process.env.PROBE_SLOW_LIMIT || 2700),
    reopen: false,
    fault: 'disk limited to 5 MB/s and one CPU while the runtime pack changes',
    options: async (ctx) => {
      const devices = [
        await sh('df --output=source /probe | tail -1'),
        await sh(`lsblk -no PKNAME $(df --output=source / | tail -1) | head -1`).then(
          (name) => `/dev/${name}`,
        ),
      ];
      return {
        wrap: [
          'sudo',
          '--preserve-env',
          'systemd-run',
          '--scope',
          '--quiet',
          `--uid=${process.getuid()}`,
          `--gid=${process.getgid()}`,
          '-p',
          'CPUQuota=100%',
          ...devices.flatMap((device) => [
            '-p',
            `IOReadBandwidthMax=${device} 5M`,
            '-p',
            `IOWriteBandwidthMax=${device} 5M`,
          ]),
          '--',
          'env',
          `HOME=${ctx.home}`,
        ],
      };
    },
  },
];

async function clean(ctx, { timeline }) {
  const started = Date.now();
  const starts = [];
  for (const name of ['first start', 'second start', 'third start']) {
    const app = ctx.app(name);
    const watch = starts.length ? ctx.watchProtection() : undefined;
    const outcome = await app.outcome(0, 900_000);
    const seen = await watch?.();
    if (outcome.type === 'ready' && !starts.length) await app.send('mark', { value: ctx.marker });
    const markers =
      outcome.type === 'ready' ? await app.send('check', { value: ctx.marker }) : undefined;
    const page =
      outcome.type === 'ready'
        ? await app.send('page').catch((error) => `${error.code} ${error.message}`)
        : undefined;
    const guest = await ctx
      .guest('df -BM --output=size,used,avail / | tail -1; uname -r')
      .catch((error) => error.message);
    const protection = await ctx.protection().catch((error) => error.message);
    const closing = Date.now();
    await app.close();
    starts.push({
      name,
      ...pick(outcome),
      seconds: Math.round(outcome.ms / 1000),
      closeSeconds: Math.round((Date.now() - closing) / 1000),
      markers,
      page,
      guest: guest.replaceAll('\n', ' '),
      hostMegabytes: Number(await sh(`du -sm ${ctx.home} | cut -f1`)),
      protection,
      beforeRules: seen,
      timeline: timeline(app.events),
    });
    log(starts.at(-1));
  }
  const good = starts.every(
    (item) => item.type === 'ready' && same(item.markers) && item.page === true,
  );
  if (starts.at(-1).type === 'ready') await ctx.save('finished');
  return {
    result: good ? 'repaired' : 'stuck',
    seconds: Math.round((Date.now() - started) / 1000),
    attempts: starts,
  };
}

const lostWhileRunning = (break_, probe) => async (ctx) => {
  const started = Date.now();
  const app = ctx.app('running');
  const ready = await app.outcome();
  if (ready.type !== 'ready') throw new Error('The computer was not ready before the fault.');
  const steps = [];
  const step = (name, value) => (
    steps.push({ name, at: Math.round((Date.now() - started) / 1000), ...value }),
    value
  );
  const running = app
    .send('exec', { script: 'echo run >> count; sleep 25; echo done' }, 600_000)
    .catch((error) => pick(error));
  await delay(6000);
  let from = app.events.length;
  await break_(ctx);
  step('fault');
  const command = await limited(running, 90_000, 'The running command').catch((error) => ({
    message: error.message,
  }));
  step('running command', command);
  const works = async () => {
    const value = await app
      .send('exec', { script: probe }, 60_000)
      .catch((error) => ({ message: error.message, code: error.code }));
    return { works: value.exitCode === 0, ...value };
  };
  step('next command', await works());
  if (app.events.length === from)
    step('report the loss', { value: await app.send('lost', { reason: 'probe' }) });
  let recovery;
  const wait = async (seconds) => {
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) {
      const last = app.events
        .slice(from)
        .findLast((event) => ['ready', 'error', 'status'].includes(event.type));
      if (last?.type === 'ready' && (await works()).works) return true;
      if (!last && Date.now() > until - seconds * 1000 + 60_000) return (await works()).works;
      await delay(5000);
    }
    return false;
  };
  if (await wait(300)) recovery = 'by itself';
  else {
    from = app.events.length;
    await app.send('retry');
    if (await wait(300)) recovery = 'try again';
  }
  step('recovery', { recovery: recovery ?? 'never' });
  let last = app;
  if (!recovery) {
    await app.close();
    await ctx.powerLoss();
    last = ctx.app('reopened');
    step('quit and open', pick(await last.outcome()));
  }
  const markers = await last
    .send('check', { value: ctx.marker })
    .catch((error) => ({ check: error.message }));
  const count = await last
    .send('exec', { script: 'cat count' })
    .catch((error) => ({ message: error.message }));
  const protection = await ctx.protection().catch((error) => error.message);
  await last.close();
  const runs = (count.output ?? '').split(' ').filter((word) => word === 'run').length;
  return {
    result: Object.values(markers).includes(false)
      ? 'data-lost'
      : recovery && same(markers) && runs <= 1
        ? 'repaired'
        : 'stuck',
    recovery: recovery ?? 'only after quitting',
    seconds: Math.round((Date.now() - started) / 1000),
    attempts: steps,
    timesTheCommandRan: runs,
    markers,
    protection,
  };
};

const watcher = (port) => `
cat > $G/usr/local/bin/probe-watch <<'WATCH'
#!/bin/bash
while :; do
  read -r up _ < /proc/uptime
  pid=$(pgrep -f '^/usr/bin/sleep infinity' | head -1)
  rules=$(iptables -S 2>/dev/null | grep -cE -- '-A DOCKER-USER -i nod-(workspace|browser) -j NOD-WORKLOADS|-A INPUT -i nod-(workspace|browser) -j DROP')
  reached=-
  if [ -n "$pid" ]; then
    reached=no
    nsenter -t $pid -n timeout 1 bash -c '</dev/tcp/192.168.5.2/${port}' 2>/dev/null && reached=yes
  fi
  echo "$up \${pid:-0} $rules $reached" >> /run/probe-watch
  sleep 0.1
done
WATCH
chmod 755 $G/usr/local/bin/probe-watch
cat > $G/etc/systemd/system/probe-watch.service <<'UNIT'
[Unit]
DefaultDependencies=no
After=local-fs.target
[Service]
ExecStart=/usr/local/bin/probe-watch
UNIT
mkdir -p $G/etc/systemd/system/sysinit.target.wants
ln -sf ../probe-watch.service $G/etc/systemd/system/sysinit.target.wants/probe-watch.service`;

async function rulesAtBoot(ctx) {
  const started = Date.now();
  let connections = 0;
  const listener = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  await ctx.offline(watcher(listener.address().port));
  const app = ctx.app('rules-at-boot');
  const outcome = await app.outcome();
  await delay(3000);
  const rows = (await ctx.guest('cat /run/probe-watch')).split('\n').map((line) => line.split(' '));
  await app.close();
  listener.close();
  const open = rows.filter(([, pid, rules]) => pid !== '0' && Number(rules) < 4);
  const reached = rows.filter((row) => row[3] === 'yes');
  return {
    result: outcome.type === 'ready' && !open.length && !reached.length ? 'repaired' : 'stuck',
    seconds: Math.round((Date.now() - started) / 1000),
    looks: rows.length,
    workspaceRunningWithoutRules: open.length
      ? `${open[0][0]} s to ${open.at(-1)[0]} s after boot`
      : 'never',
    workspaceReachedTheHost: reached.length
      ? `${reached.length} times, ${reached[0][0]} s to ${reached.at(-1)[0]} s after boot`
      : 'never',
    connectionsOnTheHost: connections,
    attempts: [pick(outcome)],
  };
}

async function repairs(ctx, { timeline }) {
  const started = Date.now();
  await session(ctx, filesystemError, true);
  await ctx.save('damaged');
  const seen = [
    {
      state: (
        await ctx.offline(
          'dumpe2fs -h $PART 2>/dev/null | grep -E "state|features|error"; cat /dev/null',
          { mount: false },
        )
      ).replace(/\s+/g, ' '),
    },
  ];
  const ways = {
    nothing: undefined,
    'e2fsck -fy on the disk': [
      'e2fsck -fy $PART >/tmp/fsck.log 2>&1 || true; tail -6 /tmp/fsck.log; rm /tmp/fsck.log',
      { mount: false },
    ],
    'kernel started with rw instead of ro': [
      `mount $BOOT $G; grep -c ' ro ' $G/grub/grub.cfg; sed -i 's/ ro / rw /' $G/grub/grub.cfg`,
      { mount: false },
    ],
    'mounted read-write once by another kernel': ['ls $G | head -3; dmesg | grep EXT4 | tail -3'],
  };
  for (const [name, way] of Object.entries(ways)) {
    await ctx.restore('damaged');
    const output = way
      ? await ctx
          .offline(...way)
          .catch((error) => `failed: ${error.message.slice(-200)} ${error.stderr ?? ''}`)
      : undefined;
    const app = ctx.app(name);
    const outcome = await app.outcome();
    const markers =
      outcome.type === 'ready' ? await app.send('check', { value: ctx.marker }) : undefined;
    seen.push({
      repair: name,
      output: output?.slice(-500),
      ...pick(outcome),
      markers,
      writable:
        outcome.type === 'ready'
          ? await ctx
              .guest(`grep ' / ' /proc/mounts; dmesg | grep EXT4 | tail -4`)
              .catch((error) => error.message)
          : undefined,
    });
    log(seen.at(-1));
    await app.close();
  }
  return {
    result: 'not-run',
    note: 'an experiment about possible repairs, not a fault',
    seconds: Math.round((Date.now() - started) / 1000),
    attempts: seen,
  };
}

export const special = [
  {
    id: 'I1',
    row: 'I1',
    fault: 'none: containers of a finished computer start with the guest',
    run: rulesAtBoot,
  },
  {
    id: 'X1',
    row: 'X1',
    fault: 'filesystem error with an open deleted file, then different repairs',
    run: repairs,
  },
  {
    id: 'H4',
    row: 'H4',
    base: 'empty',
    saves: 'finished',
    fault: 'none: first start, second start, third start',
    run: clean,
  },
  {
    id: 'K5-killed',
    row: 'K5',
    fault: 'virtual machine killed while a command runs',
    run: lostWhileRunning(
      () => root(`pkill -KILL -f '^[^ ]*qemu-system.*/probe/home'`),
      'echo works',
    ),
  },
  {
    id: 'K5-readonly',
    row: 'K5',
    fault: 'guest filesystem turns read-only while a command runs',
    run: lostWhileRunning(
      (ctx) =>
        ctx.guest(
          'echo 1 > /proc/sys/kernel/sysrq; echo u > /proc/sysrq-trigger; sleep 1; grep " / " /proc/mounts',
        ),
      'date > written && cat written',
    ),
  },
  {
    id: 'V8',
    row: 'V8',
    fault: '/dev/kvm missing, then not permitted, then restored',
    run: async (ctx) => {
      const started = Date.now();
      await root('mv /dev/kvm /dev/kvm-away');
      const app = ctx.app('V8');
      const seen = [{ attempt: 'missing', ...pick(await app.outcome(0, 120_000)) }];
      await root('mv /dev/kvm-away /dev/kvm; chown root:root /dev/kvm; chmod 600 /dev/kvm');
      let from = app.events.length;
      await app.send('retry');
      seen.push({ attempt: 'not permitted', ...pick(await app.outcome(from, 120_000)) });
      await root('chmod 666 /dev/kvm');
      from = app.events.length;
      let result = await app.selfRecovery(from, { quiet: 150_000 });
      let recovery = result?.type === 'ready' ? 'by itself' : undefined;
      if (!recovery) {
        from = app.events.length;
        await app.send('retry');
        result = await app.outcome(from);
        recovery = result.type === 'ready' ? 'try again' : 'never';
      }
      seen.push({ attempt: 'restored', ...pick(result), recovery });
      const chat = app.events.some((event) => event.type === 'chat');
      const markers = result.type === 'ready' ? await app.send('check', { value: ctx.marker }) : {};
      await app.close();
      const named =
        seen.slice(0, 2).every((item) => item.code) && seen[0].message !== seen[1].message;
      return {
        result: result.type === 'ready' && same(markers) && named ? 'named' : 'stuck',
        sameMessage: seen[0].message === seen[1].message,
        recovery,
        chatWorked: chat,
        seconds: Math.round((Date.now() - started) / 1000),
        attempts: seen,
        markers,
      };
    },
  },
];
