import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { App, execute, log, pick, report, root } from './lib.mjs';

const work = process.env.PROBE_WORK;
const data = join(work, 'profile');
const saved = join(work, 'saved');
const only = (process.env.PROBE_FAULTS || '').split(',').filter(Boolean);
const platform = `${process.platform}-${process.arch}`;
const state = join(data, 'database/state.json');
const computer = join(data, 'desktop-runtime/state.json');
const edit = async (path, change) =>
  writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, 'utf8')))));
const app = (label, wrap) =>
  new App({ label, wrap, env: { PROBE_DATA: data, PROBE_MODE: 'database', HOME: work } });
const killDatabase = () =>
  execute('pkill', ['-KILL', '-f', join(data, 'database/data')]).catch(() => {});
const oldComputer = async () => {
  await mkdir(join(data, 'desktop-runtime'), { recursive: true });
  await writeFile(computer, JSON.stringify({ version: 1, initializing: false }));
};

const faults = [
  {
    id: 'H8-crash',
    row: 'H8',
    fault: 'server killed, then started again',
    inject: () => {},
    crash: true,
  },
  { id: 'D2-missing', row: 'D2', fault: 'database/state.json missing', inject: () => rm(state) },
  {
    id: 'D2-missing-computer',
    row: 'D2',
    fault: 'database/state.json missing, desktop-runtime/state.json present',
    inject: async () => {
      await rm(state);
      await oldComputer();
    },
  },
  {
    id: 'D2-empty',
    row: 'D2',
    fault: 'database/state.json empty',
    inject: () => writeFile(state, ''),
  },
  {
    id: 'D2-zeros',
    row: 'D2',
    fault: 'database/state.json filled with NUL bytes',
    inject: () => writeFile(state, Buffer.alloc(120)),
  },
  {
    id: 'D2-password',
    row: 'D2',
    fault: 'database/state.json holds another password',
    inject: () => edit(state, (value) => ({ ...value, password: 'a'.repeat(64) })),
  },
  {
    id: 'D3-version',
    row: 'D3',
    fault: 'PG_VERSION missing',
    inject: () => rm(join(data, 'database/data/PG_VERSION')),
  },
  {
    id: 'D3-control',
    row: 'D3',
    fault: 'PG_VERSION and global/pg_control missing',
    kept: true,
    inject: async () => {
      await rm(join(data, 'database/data/PG_VERSION'));
      await rm(join(data, 'database/data/global/pg_control'));
    },
  },
];

async function keptBeside() {
  const names = await readdir(join(data, 'database'));
  const kept = [];
  for (const name of names) {
    if (name === 'data') continue;
    if (await readdir(join(data, 'database', name, 'base')).catch(() => undefined)) kept.push(name);
  }
  return kept;
}

async function attempts(fault, wrap) {
  const started = Date.now();
  const seen = [];
  const one = app(fault.id, wrap);
  let result = await one.outcome(0, 240_000);
  seen.push({ attempt: 'open', ...pick(result) });
  if (result.type === 'error') {
    const from = one.events.length;
    const self = await one.selfRecovery(from, { limit: 180_000 });
    seen.push({
      attempt: 'by itself',
      ...(self ? pick(self) : { type: 'nothing' }),
      ...one.tries(from),
    });
    if (self) result = self;
  }
  if (result.type === 'error') {
    const from = one.events.length;
    await one.send('retry');
    result = await one.outcome(from, 240_000);
    seen.push({ attempt: 'try again', ...pick(result) });
  }
  let markers;
  if (result.type === 'ready')
    markers = await one
      .send('check', { value: 'synthetic' })
      .catch((error) => ({ db: error.message }));
  const move = one.events.findLast((event) => event.type === 'database')?.pendingMove;
  await one.close();
  await killDatabase();
  const kept = await keptBeside();
  const whole = markers?.db === true;
  report({
    id: fault.id,
    row: fault.row,
    platform,
    fault: fault.fault,
    result:
      result.type !== 'ready'
        ? 'stuck'
        : whole && !move
          ? 'repaired'
          : fault.kept && kept.length
            ? 'repaired'
            : whole
              ? 'stuck'
              : 'data-lost',
    seconds: Math.round((Date.now() - started) / 1000),
    attempts: seen,
    markers,
    secondMovePending: move,
    oldFolderKept: kept,
  });
}

async function namespaces() {
  const id = 'D6-namespace';
  const wrap = (name) => [
    'sudo',
    '--preserve-env',
    'unshare',
    '--pid',
    '--fork',
    '--mount-proc',
    'bash',
    '-c',
    `exec 3<&0; setpriv --reuid=${process.getuid()} --regid=${process.getgid()} --init-groups "$@" <&3 & wait; exec sleep 600 <&- >/dev/null 2>&1 3<&-`,
    name,
  ];
  const first = app(`${id}-first`, wrap('first'));
  const ready = await first.outcome(0, 120_000);
  log({ fault: id, first: pick(ready) });
  await root(`pkill -KILL -f '^${process.execPath} --import' || true`);
  await delay(1000);
  const lock = await readFile(join(data, 'database/data/postmaster.pid'), 'utf8').catch(() => '');
  log({
    fault: id,
    savedProcess: lock.split('\n')[0],
    running: await execute('pgrep', ['-fa', join(data, 'database/data')]).then(
      (value) => value.stdout.trim(),
      () => 'none',
    ),
  });
  await attempts(
    { id, row: 'D6', fault: 'an earlier PostgreSQL still runs in another process namespace' },
    wrap('second'),
  );
  await root(
    `pkill -KILL -f ${join(data, 'database/data')} || true; pkill -KILL -f 'sleep 600' || true`,
  );
}

await mkdir(work, { recursive: true });
const first = app('baseline');
const ready = await first.outcome(0, 240_000);
if (ready.type !== 'ready') throw new Error(`The baseline failed: ${JSON.stringify(ready)}`);
await first.send('mark', { value: 'synthetic' });
await first.close();
await cp(data, saved, { recursive: true, preserveTimestamps: true });
const all = [...faults, ...(process.platform === 'linux' ? [{ id: 'D6-namespace' }] : [])];
for (const fault of all) {
  if (only.length && !only.some((name) => fault.id.startsWith(name))) continue;
  await killDatabase();
  await rm(data, { recursive: true, force: true });
  await cp(saved, data, { recursive: true, preserveTimestamps: true });
  try {
    if (fault.id === 'D6-namespace') {
      await namespaces();
      continue;
    }
    if (fault.crash) {
      const crashed = app(`${fault.id}-before`);
      await crashed.outcome(0, 120_000);
      crashed.child.kill('SIGKILL');
      await killDatabase();
    }
    await fault.inject();
    await attempts(fault);
  } catch (error) {
    report({
      id: fault.id,
      row: fault.row,
      platform,
      fault: fault.fault,
      result: 'harness',
      error: error.message,
    });
  }
}
await killDatabase();
