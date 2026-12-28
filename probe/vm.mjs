import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { App, execute, limited, log, pick, report, root, same, sh } from './lib.mjs';
import { faults, special } from './vm-faults.mjs';

const volume = '/probe';
const marker = 'synthetic-marker';
const user = `${process.getuid()}:${process.getgid()}`;

export const ctx = {
  marker,
  home: `${volume}/home`,
  assets: (version) => `/opt/probe-assets/${version}`,
  pack: (version) => `/opt/probe-assets/${version}.tar.gz`,
  current: process.env.PROBE_PACK_VERSION || '0.11.4',
  old: process.env.PROBE_OLD_VERSION || '',
  get data() {
    return `${this.home}/profile`;
  },
  get control() {
    return join(this.data, 'desktop-runtime');
  },
  app(label, { env = {}, wrap, version = this.current, code } = {}) {
    return new App({
      label,
      wrap,
      code,
      env: {
        HOME: this.home,
        PROBE_DATA: this.data,
        NOD_RUNTIME_ASSETS: this.assets(version),
        ...env,
      },
    });
  },
  async instance() {
    const homes = await readdir(join(this.home, '.nod-desktop')).catch(() => []);
    const found = [];
    for (const name of homes) {
      const path = join(this.home, '.nod-desktop', name, 'nod');
      const disk = await stat(join(path, 'disk')).catch(() => undefined);
      if (disk) found.push({ path, at: disk.mtimeMs });
    }
    return found.sort((left, right) => right.at - left.at)[0]?.path;
  },
  async lima(args, { input = '', timeout = 120_000 } = {}) {
    const child = execute(join(this.assets(this.current), 'lima/bin/limactl'), args, {
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: this.home,
        LIMA_HOME: join(await this.instance(), '..'),
      },
    });
    child.child.stdin.on('error', () => {});
    child.child.stdin.end(input);
    return (await child).stdout.trim();
  },
  guest(script, timeout) {
    return this.lima(['shell', 'nod', 'sudo', 'bash', '-euo', 'pipefail', '-s'], {
      input: script,
      timeout,
    });
  },
  async offline(script, { disk, readOnly = false, mount = true } = {}) {
    disk ??= join(await this.instance(), 'disk');
    return root(`
G=/mnt/probe-guest; mkdir -p $G
modprobe nbd max_part=16 2>/dev/null || true
format=$(qemu-img info --output=json '${disk}' | python3 -Ic 'import json,sys;print(json.load(sys.stdin)["format"])')
if [ "$format" = raw ]; then
  DEVICE=$(losetup --find --show --partscan ${readOnly ? '--read-only' : ''} '${disk}'); release() { losetup -d $DEVICE; }
else
  DEVICE=/dev/nbd0; qemu-nbd ${readOnly ? '--read-only' : ''} --format $format --connect $DEVICE '${disk}'; release() { qemu-nbd --disconnect $DEVICE >/dev/null; }
fi
trap 'umount $G 2>/dev/null || true; release' EXIT
partprobe $DEVICE 2>/dev/null || true; udevadm settle
PART=$(lsblk -lnpbo NAME,SIZE,TYPE $DEVICE | awk '$3=="part"' | sort -k2 -n | tail -1 | cut -d' ' -f1)
BOOT=$(lsblk -lnpbo NAME,SIZE,TYPE $DEVICE | awk '$3=="part"' | sort -k2 -n | tail -2 | head -1 | cut -d' ' -f1)
${mount ? `mount ${readOnly ? '-o ro,noload' : ''} $PART $G` : ''}
${script}
sync
`);
  },
  async filler(leave) {
    const free = Number(await sh(`df --output=avail -B1 ${volume} | tail -1`));
    if (free > leave) await sh(`fallocate -l ${free - leave} ${volume}/filler`);
    return { free, left: Number(await sh(`df --output=avail -B1 ${volume} | tail -1`)) };
  },
  unfill: () => rm(`${volume}/filler`, { force: true }),
  async powerLoss() {
    for (let attempt = 0; attempt < 3; attempt++) {
      await root(
        `pkill -KILL -f '^${process.execPath} --import tsx' || true; pkill -KILL -f '${volume}/home' || true`,
      );
      await delay(500);
    }
  },
  async save(name) {
    await this.powerLoss();
    await sh(
      `rm -rf ${volume}/saved-${name}; cp -a --reflink=always ${volume}/home ${volume}/saved-${name}`,
    );
  },
  async restore(name) {
    await this.powerLoss();
    this.home = `${volume}/home`;
    await root(`rm -rf ${volume}/home ${volume}/home-moved ${volume}/filler`);
    if (name === 'empty') await mkdir(this.home, { mode: 0o755 });
    else await sh(`cp -a --reflink=always ${volume}/saved-${name} ${volume}/home`);
  },
  async disksWithMarker() {
    const list = (
      await root(
        `find ${volume}/home ${volume}/home-moved -name disk -type f -size +1M 2>/dev/null || true`,
      )
    )
      .split('\n')
      .filter(Boolean);
    const found = [];
    for (const disk of list)
      if (
        (await this.offline(
          `cat $G/var/lib/docker/volumes/nod-workspace-*/_data/probe-marker 2>/dev/null || true`,
          { disk, readOnly: true },
        ).catch((error) => `error ${error.message.slice(-80)}`)) === marker
      )
        found.push(disk.replace(volume, ''));
    return { disks: list.length, withMarker: found };
  },
  rules: `
workspace=$(/usr/local/bin/docker ps --quiet --filter name=nod-workspace --filter name=nod-browser | wc -l)
rules=$(iptables -S 2>/dev/null | grep -cE -- '-A DOCKER-USER -i nod-(workspace|browser) -j NOD-WORKLOADS|-A INPUT -i nod-(workspace|browser) -j DROP' || true)
echo "$workspace $rules"`,
  async protection() {
    const [running, rules] = (await this.guest(this.rules, 15_000)).split(' ').map(Number);
    return { running, rules, open: running > 0 && rules < 4 };
  },
  watchProtection() {
    const seen = { looks: 0, openLooks: 0, firstOpen: undefined, lastOpen: undefined };
    let done = false;
    const started = Date.now();
    const loop = (async () => {
      while (!done) {
        const value = await this.protection().catch(() => undefined);
        if (value) {
          seen.looks++;
          if (value.open) {
            seen.openLooks++;
            seen.firstOpen ??= Math.round((Date.now() - started) / 100) / 10;
            seen.lastOpen = Math.round((Date.now() - started) / 100) / 10;
          }
        }
        await delay(500);
      }
      return seen;
    })();
    return () => ((done = true), loop);
  },
  async release(version) {
    const files = [];
    const base = this.assets(version);
    for (const path of (
      await sh(`cd ${base} && find . -type f -printf '%P\\n' | LC_ALL=C sort`)
    ).split('\n')) {
      const metadata = await stat(join(base, path));
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(join(base, path))) hash.update(chunk);
      files.push({
        path,
        bytes: metadata.size,
        mode: metadata.mode & 0o111 ? 0o755 : 0o644,
        sha256: hash.digest('hex'),
      });
    }
    const pack = this.pack(version);
    const release = {
      version: 1,
      platform: `${process.platform}-${process.arch}`,
      id: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
      archive: {
        file: basename(pack),
        bytes: (await stat(pack)).size,
        sha256: (await sh(`sha256sum ${pack}`)).split(' ')[0],
      },
      files,
    };
    const directory = '/opt/probe-assets/resources';
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'runtime-release.json'), JSON.stringify(release));
    await symlink(
      join(process.env.PROBE_SUBJECT_DIR, 'postgres'),
      join(directory, 'postgres'),
    ).catch(() => {});
    return directory;
  },
};

export const timeline = (events) => {
  const marks = {};
  for (const event of events)
    if (['status', 'ready', 'database', 'chat'].includes(event.type))
      marks[event.type === 'status' ? event.message : event.type] ??=
        Math.round(event.ms / 100) / 10;
  return marks;
};

export async function attempts(fault, options = {}) {
  const started = Date.now();
  const limit = (fault.limit ?? 600) * 1000;
  const seen = [];
  const note = (attempt, event, from) => {
    seen.push({
      attempt,
      ...(event ? pick(event) : { type: 'nothing' }),
      ...(from === undefined ? {} : app.tries(from)),
      at: Math.round((Date.now() - started) / 1000),
    });
    return event;
  };
  let app = ctx.app(fault.id, options);
  const watch = fault.watch ? ctx.watchProtection() : undefined;
  const during = Promise.resolve(fault.during?.(ctx, app)).catch((error) =>
    log({ fault: fault.id, during: error.message }),
  );
  let result = note('open', await app.outcome(0, limit));
  const first = result.type === 'error' ? pick(result) : undefined;
  await limited(during, 60_000, 'injection').catch((error) => log({ during: error.message }));
  const beforeRules = await watch?.();
  let recovery = result.type === 'ready' ? 'first attempt' : undefined;
  const cured = result.type === 'error' && Boolean(fault.cure);
  if (cured) await fault.cure(ctx, app);
  if (result.type === 'error') {
    const from = app.events.length;
    const self = note(
      cured ? 'by itself after the cause is gone' : 'by itself',
      await app.selfRecovery(from, { quiet: cured ? 150_000 : 75_000, limit }),
      from,
    );
    if (self) result = self;
    if (self?.type === 'ready') recovery = 'by itself';
  }
  if (result.type === 'error') {
    const from = app.events.length;
    await app.send('retry');
    result = note('try again', await app.outcome(from, limit));
    if (result.type === 'ready') recovery = 'try again';
  }
  if (result.type !== 'ready' && fault.reopen !== false && Date.now() - started < 420_000) {
    await app.close();
    await ctx.powerLoss();
    app = ctx.app(`${fault.id}-reopen`, {
      ...options,
      env: { ...options.env, PROBE_NETWORK: '' },
    });
    result = note('quit and open', await app.outcome(0, limit));
    if (result.type === 'ready') recovery = 'quit and open';
  }
  let markers;
  let protection;
  if (result.type === 'ready') {
    if (fault.fresh) await app.send('mark', { value: marker });
    markers = await app
      .send('check', { value: marker })
      .catch((error) => ({ check: error.message }));
    protection = await ctx.protection().catch((error) => ({ error: error.message.slice(-120) }));
  }
  const offers = seen.findLast((item) => item.offers)?.offers;
  await app.close();
  await ctx.powerLoss();
  const whole = markers && same(markers);
  const kept = whole
    ? undefined
    : await ctx.disksWithMarker().catch((error) => error.message.slice(-160));
  const lost = markers && Object.values(markers).includes(false);
  return {
    id: fault.id,
    row: fault.row,
    platform: 'linux-desktop',
    fault: fault.fault,
    result: lost
      ? 'data-lost'
      : result.type !== 'ready' || !whole || recovery === 'quit and open'
        ? 'stuck'
        : fault.cure && first
          ? fault.named?.(first)
            ? 'named'
            : 'stuck'
          : 'repaired',
    recovery: recovery ?? 'never',
    code: first?.code,
    seconds: Math.round((Date.now() - started) / 1000),
    attempts: seen,
    markers,
    protection,
    beforeRules,
    requests: app.events
      .filter((event) => event.type === 'request')
      .map(({ from, fault }) => `${fault}@${from}`),
    offers,
    kept,
    timeline: timeline(app.events),
  };
}

async function prepareBase(name) {
  if (name === 'empty') return;
  const [kind] = name.split(':');
  await ctx.restore('empty');
  const legacy = kind === 'legacy';
  const options =
    kind === 'finished'
      ? {}
      : {
          version: ctx.old,
          code: process.env.PROBE_OLD_CODE_DIR,
          env: {
            PROBE_RESOURCES: process.env.PROBE_OLD_CODE_DIR,
            ...(legacy ? { PROBE_MODE: 'legacy' } : {}),
          },
        };
  const current = ctx.current;
  if (kind !== 'finished') ctx.current = ctx.old;
  const app = ctx.app(`base-${kind}`, options);
  const ready = await app.outcome(0, 900_000);
  if (ready.type !== 'ready')
    throw new Error(`The ${kind} baseline failed: ${JSON.stringify(ready)}`);
  await app.send('mark', { value: marker });
  const markers = await app.send('check', { value: marker });
  const guest = await ctx
    .guest(
      'df -B1M --output=size,used,avail / | tail -1; uname -r; /usr/local/bin/docker version --format "{{.Server.Version}}"',
    )
    .catch((error) => error.message);
  const seconds = timeline(app.events);
  await app.close();
  ctx.current = current;
  const instance = await ctx.instance();
  log({
    base: kind,
    markers,
    timeline: seconds,
    guest: guest.replaceAll('\n', ' | '),
    disk: await sh(
      `du -sm ${instance} | cut -f1; ls -las ${instance}; qemu-img info ${instance}/disk; df -h ${volume} / | cat`,
    ).catch((error) => error.message),
  });
  if (!same(markers)) throw new Error('The baseline markers could not be written.');
  await ctx.save(kind);
}

const wanted = process.env.PROBE_FAULTS.split(',')
  .map((name) => name.trim())
  .filter(Boolean);
const chosen = [...faults, ...special].filter((fault) =>
  wanted.some((name) => fault.id === name || fault.row === name),
);
const missing = wanted.filter(
  (name) => !chosen.some((fault) => fault.id === name || fault.row === name),
);
if (missing.length) throw new Error(`Unknown faults: ${missing.join(', ')}`);
await root(`chown ${user} ${volume}`);
const bases = new Map();
for (const fault of chosen) {
  const base = fault.base ?? 'finished';
  const started = Date.now();
  try {
    if (!bases.has(base))
      bases.set(
        base,
        await prepareBase(base).then(
          () => true,
          (error) => error,
        ),
      );
    if (bases.get(base) !== true) throw bases.get(base);
    await ctx.restore(base);
    if (fault.run) {
      report({
        row: fault.row,
        platform: 'linux-desktop',
        fault: fault.fault,
        ...(await fault.run(ctx, { attempts, timeline })),
        id: fault.id,
      });
      if (fault.saves) bases.set(fault.saves, true);
    } else {
      await fault.inject?.(ctx);
      report(await attempts(fault, (await fault.options?.(ctx)) ?? {}));
    }
  } catch (error) {
    report({
      id: fault.id,
      row: fault.row,
      platform: 'linux-desktop',
      fault: fault.fault,
      result: 'harness',
      seconds: Math.round((Date.now() - started) / 1000),
      error: `${error.message} ${error.stderr ?? ''}`.slice(-1500),
    });
  } finally {
    await ctx.powerLoss();
    await sh(
      `rm -rf /tmp/lima-log; mkdir -p "$PROBE_OUTPUT/logs/${fault.id}"; for f in $(find ${volume}/home/.nod-desktop -maxdepth 3 \\( -name 'serial*.log' -o -name 'ha.std*.log' \\) 2>/dev/null); do tail -c 60000 "$f" > "$PROBE_OUTPUT/logs/${fault.id}/$(basename "$f")"; done`,
    ).catch(() => {});
  }
}
