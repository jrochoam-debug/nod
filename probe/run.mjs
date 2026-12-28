import { mkdirSync } from 'node:fs';
import {
  attempt,
  delay,
  disk,
  engine,
  existsSync,
  freeBytes,
  join,
  log,
  mkdir,
  pack,
  ps,
  quiet,
  report,
  restore,
  rm,
  root,
  snapshot,
  stat,
  stopEverything,
  wsl,
} from './harness.mjs';
import { clean, groups as standard, main, small } from './faults.mjs';
import { apps } from './app.mjs';
import { flows } from './flows.mjs';

const groups = { ...standard, ...flows, ...apps };

mkdirSync(root, { recursive: true });
const [group, part] = process.argv[2].split('+');
const only = (process.env.PROBE_ONLY || '').split(/[\s,]+/).filter(Boolean);
const faults = groups[group]?.filter(
  ({ id }) =>
    (!only.length || only.some((name) => id.startsWith(name))) && (!part || id.startsWith(part)),
);
if (!faults?.length) throw new Error(`Unknown group ${group}.`);

const unusable = (value) => /^error/.test(value ?? 'error no marker');
function judge(fault, attempts, problem) {
  const [first, second, last] = attempts;
  const lost = attempts.find(({ markers }) =>
    fault.keep.some((name) => markers?.[name] === 'missing'),
  );
  if (lost)
    return [
      'data-lost',
      `${fault.keep.filter((name) => lost.markers[name] === 'missing')} marker missing after attempt ${lost.attempt}`,
    ];
  if (/deleted|not kept/.test(problem ?? '')) return ['data-lost', problem];
  const good = (value) =>
    value?.result === 'ready' && fault.keep.every((name) => value.markers?.[name] === 'present');
  const unusableReady = [first, second].find(
    (value) =>
      value?.result === 'ready' && fault.keep.some((name) => unusable(value.markers?.[name])),
  );
  if (good(first) || good(second))
    return problem
      ? ['stuck', problem]
      : ['repaired', good(first) ? undefined : 'attempt 1 failed'];
  if (unusableReady) return ['stuck', 'Nod said ready, but the workspace did not work'];
  if (fault.named) {
    const named = [first, second]
      .filter(Boolean)
      .every((value) => value.code && fault.named(value));
    if (named && good(last)) return ['named'];
    return [
      'stuck',
      !named ? 'no exact reason or action' : 'not ready after the fault was removed',
    ];
  }
  if (fault.reset && [first, second].every((value) => value?.reset))
    return ['named', 'Reset offered'];
  return ['stuck', good(last) ? 'ready only after the fault was removed' : 'never ready'];
}

let saved;
let dirty = false;
async function baseline() {
  if (saved && !dirty) return;
  if (saved) await restore(saved);
  else {
    await rm(main, { recursive: true, force: true });
    const first = await attempt(clean.id, 'setup', { dataRoot: main, mark: true, limit: 900_000 });
    const second = await attempt(clean.id, 'second', { dataRoot: main });
    const file = join((await disk(main)) ?? '', 'ext4.vhdx');
    log(
      `The finished disk has ${Math.round((await stat(file)).size / 1024 ** 2)} MB, C: has ${Math.round((await freeBytes('C:\\')) / 1024 ** 3)} GB free.`,
    );
    const ok = [first, second].every(
      ({ markers }) => markers?.database === 'present' && markers?.workspace === 'present',
    );
    await report({
      id: clean.id,
      title: clean.title,
      result: ok ? 'repaired' : 'stuck',
      seconds: [first.seconds, second.seconds],
    });
    if (!ok) throw new Error('The clean setup failed, so no fault can be judged.');
    saved = await snapshot(main, 'main');
  }
  dirty = false;
}

async function run(fault) {
  const context = {};
  const attempts = [];
  const dataRoot = fault.dataRoot ?? main;
  const options = {
    dataRoot,
    limit: fault.limit,
    mode: fault.mode,
    mark: fault.mark,
    ...fault.options,
  };
  const go = async (label, extra) => {
    context.last = await attempt(fault.id, label, { ...options, ...extra });
    attempts.push(context.last);
    return context.last;
  };
  log(`\n=== ${fault.id}: ${fault.title}`);
  if (fault.run)
    return fault.run({
      baseline: async () => {
        await baseline();
        dirty = true;
      },
    });
  if (dataRoot === main) await baseline();
  if (fault.row) {
    await rm(small, { recursive: true, force: true });
    const made = await attempt(fault.id, 'prepare', { ...options, mark: true });
    if (made.markers?.database !== 'present') throw new Error('The database baseline failed.');
  }
  try {
    dirty ||= dataRoot === main;
    await fault.inject?.(context);
    if (fault.mark) await mkdir(dataRoot, { recursive: true });
    if (fault.lifecycle) {
      await go('1');
      await go('hands-off', {
        mode: 'lifecycle',
        handsOff: fault.lifecycle.handsOff,
        limit: fault.lifecycle.handsOff + 700_000,
        onError: () => fault.heal(context),
      });
      const [first, second] = attempts;
      const [result, note] = judge({ ...fault, named: undefined }, [first, second]);
      const named = first.code && fault.named?.(first);
      const alone = result === 'repaired' && !second.clicked;
      return [
        alone && (named || !fault.named) ? 'named' : result === 'data-lost' ? result : 'stuck',
        [
          note,
          !alone && second.clicked && 'became ready only after Try again',
          fault.named && !named && 'no exact reason or action',
        ]
          .filter(Boolean)
          .join('; '),
        attempts,
      ];
    }
    await go('1', fault.first);
    await fault.between?.(context);
    await go('2');
    const settled = attempts.some(
      ({ result, markers }) =>
        result === 'ready' && fault.keep.every((name) => markers?.[name] === 'present'),
    );
    if (!settled && !fault.permanent) {
      await fault.heal?.(context);
      if (fault.heal) await go('healed');
    } else if (fault.heal) await quiet(Promise.resolve(fault.heal(context)));
    const problem = await fault.verify?.(context);
    const [result, note] = judge(fault, attempts, problem);
    if (dataRoot === main) {
      const last = attempts.at(-1);
      dirty = !(
        last.result === 'ready' &&
        last.markers.database === 'present' &&
        last.markers.workspace === 'present'
      );
    }
    return [result, [note, problem !== note && problem].filter(Boolean).join('; '), attempts];
  } finally {
    await quiet(Promise.resolve(fault.after?.(context)));
  }
}

log(`Group ${group}: ${faults.map(({ id }) => id).join(', ')}`);
log(`Engine ${existsSync(engine)}, pack ${pack} ${(await stat(pack)).size} bytes.`);
log(await wsl(['--version']));
log(await ps('(Get-MpComputerStatus).RealTimeProtectionEnabled').catch((error) => error.message));
const summary = [];
for (const fault of faults) {
  const started = Date.now();
  let value;
  try {
    const [result, note, attempts] = await Promise.race([
      run(fault),
      delay(45 * 60_000, undefined, { ref: false }).then(() => {
        throw new Error('The harness gave this fault up after 45 minutes.');
      }),
    ]);
    value = {
      result,
      note: note || undefined,
      attempts: attempts.map(
        ({
          attempt: label,
          result: outcome,
          seconds,
          code,
          step,
          wslCode,
          exitCode,
          action,
          markers,
          clicked,
          stage,
          message,
        }) => ({
          label,
          outcome,
          seconds,
          stage,
          code,
          step,
          wslCode,
          exitCode,
          action,
          markers,
          clicked,
          message: message?.slice(0, 220),
        }),
      ),
    };
  } catch (error) {
    value = { result: 'infra', note: error.message.slice(0, 1200) };
    dirty = true;
    if (!saved && /clean setup failed/.test(error.message)) {
      await report({ id: fault.id, title: fault.title, ...value });
      break;
    }
  }
  value = {
    id: fault.id,
    title: fault.title,
    minutes: Math.round((Date.now() - started) / 6000) / 10,
    ...value,
  };
  summary.push(value);
  await report(value);
  if (!saved) await stopEverything();
  await delay(500);
}
log('\nSUMMARY');
for (const { id, result, minutes, note } of summary)
  log(`${id.padEnd(24)} ${result.padEnd(10)} ${String(minutes).padStart(5)} min  ${note ?? ''}`);
await quiet(stopEverything());
process.exit(0);
