import {
  attempt,
  delay,
  disk,
  distributionOf,
  engine,
  events,
  existsSync,
  fill,
  freeBytes,
  guest,
  installWslAgain,
  join,
  log,
  mkdir,
  open,
  ps,
  quiet,
  readJson,
  release,
  restore,
  rm,
  root,
  secondDrive,
  sh,
  snapshot,
  stat,
  statePath,
  stopEverything,
  waitUntil,
  writeFile,
  wsl,
} from './harness.mjs';
import { both, main, startDocker, zeroed } from './faults.mjs';

const GB = 1024 ** 3;
const profile = (name) => join('D:\\probe\\profiles', name);
const reached =
  (pattern, wait = 500, after) =>
  (seen) => {
    const from = after ? seen.findIndex(({ message }) => after.test(message ?? '')) : 0;
    if (from < 0) return false;
    const hit = seen
      .slice(from)
      .find(({ kind, message }) => kind === 'status' && pattern.test(message));
    return hit && Date.now() - hit.at > wait;
  };
const powerCut = () =>
  sh('taskkill.exe', ['/F', '/IM', 'vmwp.exe'], { allow: () => true }).then((output) =>
    log(`  Power cut: ${output.replace(/\s+/g, ' ').slice(0, 200)}`),
  );
const restartService = () =>
  ps('Restart-Service WSLService -Force', undefined, { timeout: 120_000 });
const discard = async (dataRoot) => {
  await stopEverything();
  await quiet(wsl(['--unregister', distributionOf(dataRoot)]));
  await rm(dataRoot, { recursive: true, force: true, maxRetries: 5 });
};
const usable = (value, keep = both) =>
  value?.result === 'ready' && keep.every((name) => value.markers?.[name] === 'present');

export const flows = {};

const finishedKills = {
  start: reached(/^Starting your private/),
  storage: reached(/secure storage/, 200),
  workspace: reached(/Preparing your workspace/, 200),
  browser: reached(/Preparing your browser/, 200),
};
flows.kill = [
  {
    id: 'K1-first-setup',
    title: 'The process tree is killed at every step of one first setup, and Nod is opened again',
    run: async () => {
      const dataRoot = profile('first');
      await discard(dataRoot);
      const attempts = [];
      const go = async (label, options) => {
        const value = await attempt('K1-first-setup', label, { dataRoot, ...options });
        attempts.push(value);
        return value;
      };
      await go('database', { mode: 'database', mark: true });
      const importing = async () => {
        const saved = await readJson(statePath(dataRoot)).catch(() => ({}));
        if (!saved.computerPath) return false;
        const file = await stat(join(saved.computerPath, 'ext4.vhdx')).catch(() => ({ size: 0 }));
        return file.size > 300 * 1024 ** 2;
      };
      for (const [label, kill] of [
        ['kill-download', reached(/^Downloading/, 300)],
        ['kill-extract', reached(/^Installing/, 700, /^Downloading/)],
        ['kill-import', importing],
        ['kill-start', finishedKills.start],
        ['kill-storage', finishedKills.storage],
        ['kill-image-load', reached(/Preparing your workspace/, 8000)],
        ['kill-browser', finishedKills.browser],
      ])
        await go(label, { kill, limit: 600_000 });
      const last = await go('reopen', { limit: 600_000 });
      const again = usable(last, ['database'])
        ? last
        : await go('reopen-again', { limit: 600_000 });
      const errors = attempts.filter(({ result }) =>
        ['error', 'time-limit', 'crashed'].includes(result),
      );
      const lost = attempts.some(({ markers }) => markers?.database === 'missing');
      await discard(dataRoot);
      return [
        lost ? 'data-lost' : usable(again, ['database']) ? 'repaired' : 'stuck',
        errors.length
          ? `failed after a kill: ${errors.map(({ attempt: label, message }) => `${label}: ${message?.slice(0, 160)}`)}`
          : '',
        attempts,
      ];
    },
  },
  ...Object.entries(finishedKills).map(([name, kill]) => ({
    id: `K1-finished-${name}`,
    title: `The process tree is killed at the ${name} step of a finished computer`,
    keep: both,
    inject: () => attempt(`K1-finished-${name}`, 'killed', { dataRoot: main, kill }),
  })),
  ...[
    {
      id: 'K1-finished-ready',
      title: 'The process tree is killed while Nod is ready',
    },
    {
      id: 'K1-finished-power',
      title: 'The PC loses power while Nod is ready',
      then: async () => {
        await powerCut();
        await sh('taskkill.exe', ['/F', '/IM', 'postgres.exe'], { allow: () => true });
        await restartService();
      },
    },
    {
      id: 'K1-vm-crash',
      title: 'The WSL virtual machine crashes and Nod is closed at the same moment',
      then: powerCut,
      heal: async () => {
        const started = Date.now();
        const answer = await wsl(['--status'], { timeout: 60_000 }).then(
          () => 'answered',
          (error) => error.message.slice(0, 200),
        );
        log(`  wsl --status: ${answer} after ${Math.round((Date.now() - started) / 1000)} s.`);
        await restartService();
      },
    },
  ].map(({ id, title, then, heal }) => ({
    id,
    title,
    heal,
    keep: both,
    inject: async () => {
      await attempt(id, 'killed', {
        dataRoot: main,
        stay: true,
        kill: (seen) => seen.some(({ kind }) => kind === 'ready'),
      });
      await then?.();
    },
  })),
];

const networkFile = join(root, 'network.json');
const setNetwork = (value) => writeFile(networkFile, JSON.stringify(value));
const download = (id, title, network, { named, wait = 200_000 } = {}) => ({
  id,
  title,
  run: async () => {
    const dataRoot = profile(id.toLowerCase());
    await discard(dataRoot);
    await setNetwork(network);
    const value = await attempt(id, 'hands-off', {
      dataRoot,
      mode: 'lifecycle',
      network: networkFile,
      handsOff: wait,
      limit: 1_500_000,
      onError: () => (network.times ? undefined : setNetwork({ mode: 'ok' })),
    });
    const ranges = value.requests.map(({ from, fault }) => `${fault}@${from}`).join(' ');
    const first = value.events.find(({ kind }) => kind === 'error') ?? {};
    const isNamed = !named || Boolean(first.code && named.test(first.message));
    await discard(dataRoot);
    const alone = value.result === 'ready' && !value.clicked;
    return [
      alone && isNamed ? (named ? 'named' : 'repaired') : 'stuck',
      [
        `requests ${ranges}`,
        `first error ${first.code ?? 'without a code'}: ${first.message ?? 'none'}`,
        value.clicked && 'ready only after Try again',
        !isNamed && 'no exact reason',
      ]
        .filter(Boolean)
        .join('; '),
      [value],
    ];
  },
});
flows.network = [
  download(
    'N1-offline',
    'Offline at the first setup, then online',
    { mode: 'offline' },
    {
      named: /offline|internet|connect|network/i,
    },
  ),
  download('N1-cut', 'The download breaks once after half of the bytes', { mode: 'cut', times: 1 }),
  download('N1-503', 'The server answers 503 twice', { mode: '503', times: 2 }),
  download(
    'N1-403',
    'A firewall answers 403, then allows the download',
    { mode: '403' },
    {
      named: /403/,
    },
  ),
  download('N1-stall', 'The download stops sending data', { mode: 'stall', times: 1 }),
];

const drives = {};
const drive = async (letter, options) => (drives[letter] ??= await secondDrive(letter, options));
const chooseFolder = (id, title, prepare, options = {}) => ({
  id,
  title,
  run: async () => {
    const dataRoot = profile(id.toLowerCase());
    await discard(dataRoot);
    const computerDirectory = await prepare();
    const attempts = [];
    for (const label of ['1', '2'])
      attempts.push(
        await attempt(id, label, { dataRoot, computerDirectory, mark: true, ...options }),
      );
    const [first, second] = attempts;
    const inPlace = usable(first) || usable(second);
    log(`  WSL keeps the computer in ${await disk(dataRoot)}.`);
    if (!inPlace)
      attempts.push(await attempt(id, 'own-folder', { dataRoot, mark: true, ...options }));
    const named = [first, second].every(({ code, action }) => code && action === 'choose-folder');
    await discard(dataRoot);
    return [
      inPlace ? 'repaired' : named && usable(attempts[2]) ? 'named' : 'stuck',
      inPlace
        ? ''
        : `${named ? '' : 'no Choose folder; '}own folder afterwards: ${attempts[2].result}`,
      attempts,
    ];
  },
});
flows.storage = [
  chooseFolder('W10-drive-root', 'The owner chose the root of a second drive', async () => {
    return (await drive('N')).path;
  }),
  chooseFolder(
    'W10-absent-first',
    'The chosen drive is absent at the first setup',
    async () => 'Q:\\Nod',
  ),
  chooseFolder('W10-exfat', 'The chosen folder is on an exFAT drive', async () =>
    join((await drive('X', { format: 'exfat' })).path, 'Nod'),
  ),
  chooseFolder(
    'W10-administrators',
    'The chosen folder belongs to Administrators and Nod runs without their rights',
    async () => {
      const folder = join((await drive('N')).path, 'Locked');
      await mkdir(folder, { recursive: true });
      await sh('icacls.exe', [folder, '/setowner', '*S-1-5-32-544']);
      await sh('icacls.exe', [
        folder,
        '/inheritance:r',
        '/grant',
        '*S-1-5-32-544:(OI)(CI)F',
        '*S-1-5-18:(OI)(CI)F',
      ]);
      return folder;
    },
    { limited: true },
  ),
  {
    id: 'W10-absent-finished',
    title: 'The drive with a finished computer is detached, then attached again',
    run: async () => {
      const dataRoot = profile('detached');
      await discard(dataRoot);
      const target = await drive('N');
      const computerDirectory = join(target.path, 'Nod');
      const attempts = [];
      const go = async (label, options) => {
        attempts.push(
          await attempt('W10-absent-finished', label, { dataRoot, computerDirectory, ...options }),
        );
        return attempts.at(-1);
      };
      if (!usable(await go('setup', { mark: true }))) throw new Error('The setup on N: failed.');
      await stopEverything();
      await target.detach();
      const first = await go('1');
      const last = await go('hands-off', {
        mode: 'lifecycle',
        handsOff: 400_000,
        limit: 1_200_000,
        onError: () => target.attach(),
      });
      const file =
        existsSync(target.path) &&
        (await stat(join((await disk(dataRoot)) ?? 'Q:\\', 'ext4.vhdx')).catch(() => undefined));
      const named = Boolean(first.code && /\bN:/.test(first.message));
      await discard(dataRoot);
      return [
        [first, last].some(
          ({ markers }) => markers && Object.values(markers).includes('missing'),
        ) || !file
          ? 'data-lost'
          : usable(last) && !last.clicked && named
            ? 'named'
            : 'stuck',
        [
          !named && 'the drive is not named',
          last.clicked && 'ready only after Try again',
          !file && 'no disk',
        ]
          .filter(Boolean)
          .join('; '),
        attempts,
      ];
    },
  },
  ...[
    {
      id: 'W11-fill-import',
      title: 'The drive fills up during the first import, then space is freed',
      letter: 'P',
      reached: async (dataRoot) =>
        (await readJson(statePath(dataRoot)).catch(() => ({}))).computerPath,
    },
    {
      id: 'W11-fill-start',
      title:
        'The drive fills up when the new computer starts for the first time, then space is freed',
      letter: 'Q',
      reached: async (_dataRoot, out) =>
        events(out).some(({ message }) => /^Starting your private/.test(message ?? '')),
    },
  ].map(({ id, title, letter, reached: when }) => ({
    id,
    title,
    run: async () => {
      const target = await drive(letter, { size: 30_720 });
      const dataRoot = join(target.path, 'profile');
      const block = join(target.path, 'filler.bin');
      const attempts = [];
      const go = async (label, options) => {
        attempts.push(await attempt(id, label, { dataRoot, mark: true, ...options }));
        return attempts.at(-1);
      };
      const first = await go('1', {
        during: async ({ out }) => {
          if (await waitUntil(() => when(dataRoot, out), { limit: 240_000, every: 50 }))
            await fill(block, 0.4 * GB);
        },
      });
      const second = await go('2');
      await rm(block, { force: true });
      log(
        `  ${target.path} has ${Math.round((await freeBytes(target.path)) / 1024 ** 2)} MB free again.`,
      );
      const last = await go('healed');
      if (!usable(last)) {
        await wsl(['--shutdown']);
        await go('after wsl --shutdown');
      }
      const named = [first, second].every(
        ({ code, action, reason }) =>
          code && (['choose-folder', 'free-space'].includes(action) || reason === 'no-space'),
      );
      const amounts = /[A-Z]:.*\d (?:GB|GiB|MB)/.test(second.message ?? '');
      return [
        usable(first) || usable(second) ? 'repaired' : named && usable(last) ? 'named' : 'stuck',
        [
          !named && 'no storage code',
          !amounts && 'the message has no drive and amounts',
          `after freeing: ${last.result}`,
          attempts.length > 3 && `after wsl --shutdown: ${attempts.at(-1).result}`,
        ]
          .filter(Boolean)
          .join('; '),
        attempts,
      ];
    },
  })),
  {
    id: 'W11-fill-finished',
    title: 'The drive of a finished computer fills up while Nod works, then space is freed',
    run: async () => {
      const target = await drive('R', { size: 30_720 });
      const dataRoot = join(target.path, 'profile');
      const block = join(target.path, 'filler.bin');
      const name = distributionOf(dataRoot).slice(4);
      const attempts = [];
      const go = async (label, options) => {
        attempts.push(await attempt('W11-fill-finished', label, { dataRoot, ...options }));
        return attempts.at(-1);
      };
      const setup = await go('setup', { mark: true });
      if (!usable(setup)) throw new Error('The setup on the second drive failed.');
      await go('1', {
        stay: true,
        kill: async (seen) => {
          if (!seen.some(({ kind }) => kind === 'ready')) return false;
          await fill(block, 0.2 * GB);
          log(
            `  ${(await guest(dataRoot, `docker exec --user node nod-workspace-${name} sh -c 'head -c 1500000000 /dev/urandom > /workspace/synthetic; sync; ls -l /workspace' 2>&1 || true`, { timeout: 200_000 }).catch((error) => error.message)).replace(/\s+/g, ' ').slice(-400)}`,
          );
          return true;
        },
      });
      const second = await go('2');
      await rm(block, { force: true });
      log(
        `  ${target.path} has ${Math.round((await freeBytes(target.path)) / 1024 ** 2)} MB free again.`,
      );
      const third = await go('healed');
      if (!usable(third)) {
        await wsl(['--shutdown']);
        await go('after wsl --shutdown');
      }
      const last = attempts.at(-1);
      const lost = attempts.some(({ markers }) => Object.values(markers ?? {}).includes('missing'));
      const named =
        second.code &&
        (['choose-folder', 'free-space'].includes(second.action) || second.reason === 'no-space');
      return [
        lost
          ? 'data-lost'
          : usable(second)
            ? 'repaired'
            : named && usable(third)
              ? 'named'
              : 'stuck',
        `full drive: ${second.result} ${second.code ?? 'without a code'}; after freeing: ${third.result}; at the end: ${last.result}`,
        attempts,
      ];
    },
  },
];

const olds = {};
const updated = profile('updated');
async function oldComputer(tag) {
  if (!olds[tag]) {
    const folder = release(tag, ['nod-Setup-x64.exe', 'nod-Runtime-win32-x64.tar.gz']);
    const target = join(root, tag);
    const pack = join(folder, 'nod-Runtime-win32-x64.tar.gz');
    const setup = join(root, `${tag}-setup`);
    await mkdir(setup, { recursive: true });
    await sh('cmd.exe', ['/d', '/c', 'copy', join(folder, 'nod-Setup-x64.exe'), setup]);
    await sh(join(setup, 'nod-Setup-x64.exe'), ['/S', `/D=${target}`], { timeout: 900_000 });
    const versions = {
      engine: join(target, 'resources\\engine'),
      app: join(target, 'resources\\app'),
      pack,
    };
    await discard(updated);
    const first = await attempt('U-baseline', tag, { dataRoot: updated, mark: true, ...versions });
    if (!usable(first)) throw new Error('The setup with the earlier release failed.');
    olds[tag] = await snapshot(updated, tag);
    const hashes = await Promise.all(
      [versions.engine, engine].map(async (path) =>
        (await readJson(join(path, 'windows-runtime\\manifest.json'))).guest.sha256.slice(0, 12),
      ),
    );
    log(`Guest packs: ${hashes.join(' then ')}.`);
    if (hashes[0] === hashes[1]) throw new Error('Both releases have the same guest pack.');
  } else await restore(olds[tag]);
}
const filler = 'D:\\probe\\update-filler.bin';
const update = (id, title, { interrupt, fault, heal, named, tag = 'nod-v0.11.3' }) => ({
  id,
  title,
  run: async () => {
    await oldComputer(tag);
    const attempts = [];
    const go = async (label, options) => {
      attempts.push(await attempt(id, label, { dataRoot: updated, limit: 700_000, ...options }));
      return attempts.at(-1);
    };
    if (interrupt) {
      await interrupt(go);
      if (attempts.at(-1).result !== 'killed')
        throw new Error('Nod was ready before it could be killed, so the fault never happened.');
    }
    await fault?.();
    const first = await go('1');
    const second = await go('2');
    let last = second;
    if (heal) {
      await heal();
      if (!usable(second)) last = await go('healed');
    }
    const lost = attempts.some(({ markers }) => Object.values(markers ?? {}).includes('missing'));
    const fine = usable(first) || usable(second);
    const isNamed = named && [first, second].every((value) => value.code && named(value));
    return [
      lost ? 'data-lost' : fine ? 'repaired' : isNamed && usable(last) ? 'named' : 'stuck',
      fine
        ? ''
        : [
            named && !isNamed && 'no storage code',
            usable(last) ? 'ready only after the fault was removed' : 'never ready',
          ]
            .filter(Boolean)
            .join('; '),
      attempts,
    ];
  },
});
flows.update = [
  update('U-clean', 'Update from the earlier release without a fault', {}),
  update('W5-cut-after-update', 'The PC loses power right after the update step', {
    interrupt: async (go) => {
      await go('killed', { kill: reached(/^Starting your private/, 0) });
      await powerCut();
      await wsl(['--shutdown']);
    },
  }),
  update(
    'W5-cut-in-update',
    'The PC loses power while the new files are copied into the computer',
    {
      interrupt: async (go) => {
        const tar = join(updated, 'desktop-runtime\\guest.tar');
        let since;
        await go('killed', {
          kill: async (seen) => {
            if (seen.some(({ message }) => /^Starting your private/.test(message ?? '')))
              return true;
            const { expandedBytes } = (
              await readJson(join(engine, 'windows-runtime\\manifest.json'))
            ).guest;
            if ((await stat(tar).catch(() => ({}))).size === expandedBytes) since ??= Date.now();
            return since && Date.now() - since > 1500;
          },
        });
        await powerCut();
        await wsl(['--shutdown']);
      },
    },
  ),
  update('C2', 'Killed during the image load after an update, then wsl --shutdown', {
    tag: 'nod-v0.10.17',
    interrupt: async (go) => {
      await go('killed', { kill: reached(/Preparing your (?:workspace|browser)/, 4000) });
      await wsl(['--shutdown']);
    },
  }),
  update('W11-update-5gb', 'An update with 5 GB free on the profile drive', {
    fault: () => fill(filler, 5 * GB),
    heal: () => rm(filler, { force: true }),
    named: ({ action, reason }) =>
      ['choose-folder', 'free-space'].includes(action) || reason === 'no-space',
  }),
];

const identity = distributionOf(main).slice(4);
let legacy;
async function legacyComputer(baseline) {
  await baseline();
  if (legacy) return restore(legacy);
  const { password } = await readJson(statePath(main));
  await stopEverything();
  log(
    await guest(
      main,
      `${startDocker}
python3 /usr/local/lib/nod/windows-guest.py image <<< '{"identity":"${identity}","name":"postgres"}'
docker run -d --name synthetic-legacy --network nod-control-${identity} --env POSTGRES_USER=nod --env POSTGRES_DB=nod --env POSTGRES_PASSWORD=${password} --volume nod-postgres-${identity}:/var/lib/postgresql/data postgres:17-alpine
for attempt in $(seq 60); do docker exec synthetic-legacy psql -U nod -d nod -h 127.0.0.1 -c 'SELECT 1' > /dev/null 2>&1 && break; sleep 1; done
docker exec synthetic-legacy psql -U nod -d nod -c 'CREATE TABLE probe_marker (value integer NOT NULL)' -c 'INSERT INTO probe_marker VALUES (42)'
docker stop synthetic-legacy; docker rm synthetic-legacy; sync`,
      { timeout: 300_000 },
    ),
  );
  await wsl(['--terminate', distributionOf(main)]);
  await rm(join(main, 'database'), { recursive: true, force: true });
  legacy = await snapshot(main, 'legacy');
}
const pending = (id, title, inject, extra = {}) => ({
  id,
  title,
  run: async ({ baseline }) => {
    await legacyComputer(baseline);
    const context = {};
    await inject?.(context);
    const attempts = [];
    for (const label of ['1', '2'])
      attempts.push(await attempt(id, label, { dataRoot: main, limit: 700_000 }));
    const ready = attempts.find(({ result }) => result === 'ready');
    if (!ready && extra.heal) {
      await extra.heal(context);
      attempts.push(await attempt(id, 'healed', { dataRoot: main, limit: 700_000 }));
    }
    const lost = attempts.some(
      ({ result, markers }) => result === 'ready' && Object.values(markers).includes('missing'),
    );
    const problem = await extra.verify?.(context);
    const isNamed =
      extra.named && attempts.slice(0, 2).every((value) => value.code && extra.named(value));
    return [
      lost || problem
        ? 'data-lost'
        : usable(ready)
          ? 'repaired'
          : isNamed && usable(attempts.at(-1))
            ? 'named'
            : 'stuck',
      [
        problem,
        lost && 'the conversations in the computer are gone',
        !ready && `after the fault was removed: ${attempts.at(-1).result}`,
      ]
        .filter(Boolean)
        .join('; '),
      attempts,
    ];
  },
});
flows.legacy = [
  pending('C1-clean', 'Data from before 0.10.1 is still inside the computer'),
  pending('C1-state-nul', 'The same, and desktop-runtime/state.json is NUL-filled', () =>
    zeroed(statePath(main)),
  ),
  pending('C1-no-network-rule', 'The old database has no network rule for Nod', async () => {
    log(
      await guest(
        main,
        `${startDocker}\nfile=/var/lib/docker/volumes/nod-postgres-${identity}/_data/pg_hba.conf\nsed -i -E '/^host\\s+all\\s+all\\s+all\\s/d' "$file"; grep -v '^#' "$file"; sync`,
      ),
    );
    await wsl(['--terminate', distributionOf(main)]);
  }),
  pending(
    'C1-no-boot',
    'The same, and the computer cannot start because its disk header is damaged',
    async (context) => {
      context.path = join(await disk(main), 'ext4.vhdx');
      await wsl(['--shutdown']);
      const file = await open(context.path, 'r+');
      try {
        context.header = Buffer.alloc(1024 ** 2);
        await file.read(context.header, 0, context.header.length, 0);
        await file.write(Buffer.alloc(context.header.length), 0, context.header.length, 0);
      } finally {
        await file.close();
      }
      context.size = (await stat(context.path)).size;
    },
    {
      named: ({ action, reset }) => action !== 'install-wsl' || reset,
      heal: async ({ path, header }) => {
        const file = await open(path, 'r+');
        try {
          await file.write(header, 0, header.length, 0);
        } finally {
          await file.close();
        }
      },
      verify: ({ path }) => (existsSync(path) ? undefined : 'the old disk was deleted'),
    },
  ),
];

flows.wsl = [
  {
    id: 'H-space',
    title: 'Disk space after a finished computer is unregistered and its folder is removed',
    run: async () => {
      const dataRoot = profile('space');
      const free = async (label) => {
        const megabytes = Math.round((await freeBytes('D:\\')) / 1024 ** 2);
        log(`  ${label}: ${megabytes} MB free on D:.`);
        return megabytes;
      };
      const before = await free('Before the setup');
      await attempt('H-space', 'setup', { dataRoot, mark: true });
      await free('After the setup');
      const path = join(await disk(dataRoot), 'ext4.vhdx');
      await stopEverything();
      await free(
        `After wsl --shutdown, ${path} has ${Math.round((await stat(path)).size / 1024 ** 2)} MB`,
      );
      await wsl(['--unregister', distributionOf(dataRoot)]);
      await free(
        `After wsl --unregister, the disk ${existsSync(path) ? 'is still there' : 'is gone'}`,
      );
      await rm(dataRoot, { recursive: true, force: true });
      await free('After the folder was removed');
      await delay(60_000);
      await free('A minute later');
      await restartService();
      const kept = before - (await free('After a restart of the WSL service'));
      return [
        kept < 500 ? 'repaired' : 'stuck',
        `${kept} MB did not come back after the computer was removed`,
        [],
      ];
    },
  },
  {
    id: 'H-install-wsl',
    title: 'WSL is removed, then installed with the command behind Install WSL',
    run: async () => {
      log(await wsl(['--uninstall'], { allow: () => true }));
      const by = await installWslAgain();
      return [
        by === "Nod's own Install WSL" ? 'repaired' : 'stuck',
        `installed by: ${by ?? 'none of the commands'}`,
        [],
      ];
    },
  },
];
