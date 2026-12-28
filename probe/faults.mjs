import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { truncate } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  delay,
  disk,
  distributionOf,
  engine,
  existsSync,
  fill,
  forget,
  guest,
  hold,
  join,
  log,
  mkdir,
  open,
  ps,
  quiet,
  readJson,
  readdir,
  rename,
  rm,
  root,
  sh,
  stat,
  statePath,
  waitUntil,
  writeFile,
  wsl,
} from './harness.mjs';

export const main = join(process.env.APPDATA, 'nod-probe\\profiles\\local');
const identity = distributionOf(main).slice(4);
const control = join(main, 'desktop-runtime');
const database = join(main, 'database');
export const both = ['database', 'workspace'];
const GB = 1024 ** 3;
const system32 = join(process.env.SYSTEMROOT, 'System32');

const overwrite = async (path, bytes, position = 0) => {
  const file = await open(path, 'r+');
  try {
    await file.write(bytes, 0, bytes.length, position);
    await file.sync();
  } finally {
    await file.close();
  }
};
export const zeroed = async (path) => writeFile(path, Buffer.alloc((await stat(path)).size));
const diskFile = async () => join((await disk(main)) ?? (await savedPath()), 'ext4.vhdx');
const savedPath = async () => (await readJson(statePath(main))).computerPath;
const filler = join(root, 'filler.bin');
const emptyC = () => rm(filler, { force: true });

export const startDocker = `python3 /usr/local/lib/nod/windows-guest.py start <<< '{"identity":"${identity}"}'`;
const stopDocker = 'pkill -x dockerd; while pgrep -x dockerd > /dev/null; do sleep 0.3; done';
const inGuest = async (script) => {
  log(`  ${(await guest(main, `${script}\nsync`)).slice(-600)}`);
  await wsl(['--terminate', distributionOf(main)]);
};
const image = (name) => `$(docker image inspect --format '{{.Id}}' nod-desktop-${name}:experiment)`;
const removeContainers = `docker rm -f nod-workspace-${identity} nod-browser-${identity} > /dev/null`;

export const clean = {
  id: 'H-clean',
  title: 'A clean first setup, then a second start',
};

const coded = ({ code }) => /^(NOD|RUNTIME)_/.test(code ?? '');

const loseWslg = async (context) => {
  context.keeper?.kill();
  await wsl(['--terminate', distributionOf(main)]);
  context.keeper = spawn(
    join(system32, 'wsl.exe'),
    ['-d', distributionOf(main), '-u', 'root', '--exec', 'sleep', '3600'],
    { stdio: 'ignore', windowsHide: true },
  );
  await delay(8000);
  log(
    `  ${await guest(main, 'echo "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"; ls -d /mnt/wslg/runtime-dir; umount -l /mnt/wslg; ls -a /mnt/wslg; pgrep -x dockerd || true')}`,
  );
};

export const groups = {
  data: [
    {
      id: 'W1-empty',
      title: 'desktop-runtime/state.json is empty',
      keep: both,
      inject: () => writeFile(statePath(main), ''),
    },
    {
      id: 'W1-nul',
      title: 'desktop-runtime/state.json is filled with NUL bytes',
      keep: both,
      inject: () => zeroed(statePath(main)),
    },
    {
      id: 'W1-missing',
      title: 'desktop-runtime/state.json is missing',
      keep: both,
      inject: () => rm(statePath(main)),
    },
    {
      id: 'W1-invalid',
      title: 'desktop-runtime/state.json has an unusable password',
      keep: both,
      inject: async () =>
        writeFile(
          statePath(main),
          JSON.stringify({ ...(await readJson(statePath(main))), password: 'synthetic' }),
        ),
    },
    {
      id: 'W1-hidden',
      title: 'WSL lists the finished distribution only with --all for a moment',
      keep: both,
      inject: async () => {
        await wsl(['--shutdown']);
        await ps(
          "Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' | Where-Object { (Get-ItemProperty $_.PSPath).DistributionName -eq $env:NAME } | Set-ItemProperty -Name State -Value 3",
          { NAME: distributionOf(main) },
        );
        log(`  ${await wsl(['--list', '--verbose', '--all'])}`);
      },
    },
    {
      id: 'W1-gone',
      title: 'The whole desktop-runtime folder was deleted by hand, WSL keeps the registration',
      keep: ['database'],
      inject: async () => {
        await wsl(['--shutdown']);
        await rm(control, { recursive: true, force: true });
      },
    },
    {
      id: 'W3-locked-full',
      title: 'Registration lost, disk locked and drive almost full; then unlocked and freed',
      keep: both,
      inject: async (context) => {
        const path = await diskFile();
        await wsl(['--shutdown']);
        await forget(main);
        context.path = path;
        context.release = await hold(path);
        await fill(filler, 3 * GB);
      },
      between: async (context) => {
        await context.release();
        await emptyC();
        context.kept = existsSync(context.path);
        log(`  After attempt 1 the old disk ${context.kept ? 'is still there' : 'IS GONE'}.`);
      },
      verify: (context) =>
        existsSync(context.path)
          ? undefined
          : `the old disk was deleted (${context.kept ? 'during attempt 2' : 'during attempt 1'})`,
    },
    {
      id: 'W3-locked',
      title: 'Registration lost and the disk is locked during the first start only',
      keep: both,
      inject: async (context) => {
        const path = await diskFile();
        await wsl(['--shutdown']);
        await forget(main);
        context.path = path;
        context.release = await hold(path);
      },
      between: (context) => context.release(),
      verify: (context) => (existsSync(context.path) ? undefined : 'the old disk was deleted'),
    },
  ],
  disk: [
    {
      id: 'W4-away',
      title: 'ext4.vhdx was moved out of the profile, WSL keeps the registration',
      keep: ['database'],
      inject: async (context) => {
        context.path = await diskFile();
        await wsl(['--shutdown']);
        await rename(context.path, join(root, 'away.vhdx'));
      },
      heal: async (context) => {
        await mkdir(join(context.path, '..'), { recursive: true });
        await rename(join(root, 'away.vhdx'), context.path);
      },
      after: () => rm(join(root, 'away.vhdx'), { force: true }),
    },
    {
      id: 'W4-second-folder',
      title: 'The good disk sits in a second generated folder, WSL points at the first',
      keep: both,
      inject: async (context) => {
        const path = await diskFile();
        await wsl(['--shutdown']);
        const folder = join(control, `${distributionOf(main)}-Synth1`);
        await mkdir(folder);
        context.path = join(folder, 'ext4.vhdx');
        await rename(path, context.path);
      },
      verify: (context) => (existsSync(context.path) ? undefined : 'the good disk was deleted'),
    },
    {
      id: 'W4-truncated',
      title: 'ext4.vhdx was cut to half its size',
      keep: ['database'],
      permanent: true,
      reset: true,
      inject: async (context) => {
        context.path = await diskFile();
        await wsl(['--shutdown']);
        await truncate(context.path, Math.floor((await stat(context.path)).size / 2));
        context.size = (await stat(context.path)).size;
      },
      verify: (context) => damagedDiskKept(context.size),
    },
    {
      id: 'W4-header',
      title: 'The first megabyte of ext4.vhdx is zero',
      keep: ['database'],
      permanent: true,
      reset: true,
      inject: async (context) => {
        context.path = await diskFile();
        await wsl(['--shutdown']);
        await overwrite(context.path, Buffer.alloc(1024 ** 2));
        context.size = (await stat(context.path)).size;
      },
      verify: (context) => damagedDiskKept(context.size),
    },
    {
      id: 'W4-locked',
      title: 'Another program holds ext4.vhdx while the distribution is registered',
      keep: both,
      inject: async (context) => {
        const path = await diskFile();
        await wsl(['--shutdown']);
        context.release = await hold(path);
      },
      heal: (context) => context.release(),
      after: (context) => context.release(),
    },
    {
      id: 'W12-docker',
      title: 'docker.exe is missing from the Nod folder',
      keep: both,
      named: (result) => coded(result) && /docker\.exe/i.test(result.message),
      inject: () => rename(tool, `${tool}.away`),
      heal: () => rename(`${tool}.away`, tool),
    },
    {
      id: 'W12-manifest',
      title: 'windows-runtime/manifest.json is missing from the Nod folder',
      keep: both,
      named: (result) => coded(result) && /manifest\.json/i.test(result.message),
      inject: () => rename(manifest, `${manifest}.away`),
      heal: () => rename(`${manifest}.away`, manifest),
    },
    {
      id: 'D5-computer-state',
      title: 'desktop-runtime/state.json is held for 5 s when Nod wants to replace it',
      keep: both,
      first: {
        during: async () => {
          const release = await hold(statePath(main), 'ReadWrite');
          await waitUntil(
            async () => (await readdir(control)).some((name) => /state\.json\..*tmp/.test(name)),
            { every: 20 },
          );
          await delay(5000);
          await release();
        },
      },
    },
  ],
  guest: [
    {
      id: 'V5-layer-workspace',
      title: 'A program in the workspace image is damaged on the guest disk',
      keep: both,
      inject: () =>
        inGuest(
          'find /var/lib/docker/overlay2 -path \'*/diff/usr/bin/sleep\' | while read -r file; do echo "$file"; : > "$(readlink -f "$file" 2>/dev/null || echo "$file")"; : > "$file"; done',
        ),
    },
    {
      id: 'V5-layer-browser',
      title: 'The Node program in the browser image is damaged on the guest disk',
      keep: both,
      inject: () =>
        inGuest(
          'find /var/lib/docker/overlay2 -path \'*/diff/usr/local/bin/node\' -o -path \'*/diff/usr/bin/node\' | while read -r file; do echo "$file"; [ -L "$file" ] || : > "$file"; done',
        ),
    },
    {
      id: 'V5-image-removed',
      title: 'The browser image was removed from Docker',
      keep: both,
      inject: () =>
        inGuest(
          `${startDocker}\n${removeContainers}\ndocker image rm -f ${image('browser')} | tail -1`,
        ),
    },
    {
      id: 'V5-diffid',
      title: 'Layer metadata is damaged, so docker load reports an invalid diffID',
      keep: both,
      inject: () =>
        inGuest(`${startDocker}
${removeContainers}
id=${image('browser')}
layer=$(docker image inspect --format '{{index .RootFS.Layers 0}}' nod-desktop-browser:experiment)
${stopDocker}
printf 'sha256:%064d' 7 > "/var/lib/docker/image/overlay2/layerdb/sha256/\${layer#sha256:}/diff"
rm "/var/lib/docker/image/overlay2/imagedb/content/sha256/\${id#sha256:}"
echo "$id $layer"`),
    },
    {
      id: 'V5-network',
      title: 'The browser network exists with another subnet',
      keep: both,
      inject: () =>
        inGuest(`${startDocker}
${removeContainers}
docker network rm nod-browser-${identity}
docker network create --driver bridge --subnet 172.31.99.0/24 --opt com.docker.network.bridge.name=nod-browser --opt com.docker.network.bridge.enable_icc=false nod-browser-${identity}`),
    },
    {
      id: 'V5-label',
      title: 'The workspace container exists without the Nod label',
      keep: both,
      inject: () =>
        inGuest(`${startDocker}
docker rm -f nod-workspace-${identity} > /dev/null
docker run -d --name nod-workspace-${identity} --volume nod-workspace-${identity}:/workspace --volume nod-tools-${identity}:/home/node --entrypoint /usr/bin/sleep ${image('workspace')} infinity`),
    },
    {
      id: 'V5-volume',
      title: 'The workspace container exists without its volumes',
      keep: both,
      inject: () =>
        inGuest(`${startDocker}
docker rm -f nod-workspace-${identity} > /dev/null
docker run -d --name nod-workspace-${identity} --label dev.nod.desktop.experiment=true --entrypoint /usr/bin/sleep ${image('workspace')} infinity`),
    },
    {
      id: 'W5-script',
      title: 'windows-guest.py is empty inside the computer',
      keep: both,
      inject: () => inGuest(': > /usr/local/lib/nod/windows-guest.py'),
    },
    {
      id: 'W5-identity',
      title: '/var/lib/nod/identity is empty',
      keep: both,
      inject: () => inGuest(': > /var/lib/nod/identity'),
    },
    {
      id: 'W5-packed-image',
      title: 'The packed browser image is cut and Docker no longer has it',
      keep: both,
      inject: () =>
        inGuest(
          `${startDocker}\n${removeContainers}\ndocker image rm -f ${image('browser')} | tail -1\ntruncate -s 100M /opt/nod-assets/images/browser.tar.zst`,
        ),
    },
  ],
  docker: [
    {
      id: 'V6-store',
      title: 'The Docker store is overwritten outside its volumes',
      keep: both,
      limit: 700_000,
      inject: () =>
        inGuest(`${startDocker}
${stopDocker}
find /var/lib/docker/image /var/lib/docker/containers /var/lib/docker/network /var/lib/docker/overlay2/*/link /var/lib/docker/overlay2/*/lower -type f 2>/dev/null | while read -r file; do head -c "$(stat -c %s "$file")" /dev/urandom > "$file"; done
ls /var/lib/docker`),
    },
    {
      id: 'V6-daemon-json',
      title: '/etc/docker/daemon.json is not valid JSON',
      keep: both,
      limit: 700_000,
      inject: () => inGuest("printf '{ synthetic' > /etc/docker/daemon.json"),
    },
    {
      id: 'V6-volumes-gone',
      title: 'The whole Docker folder is gone, volumes included',
      keep: ['database'],
      limit: 700_000,
      inject: () => inGuest(`${startDocker}\n${stopDocker}\nrm -rf /var/lib/docker/*`),
      reset: true,
      verify: ({ last }) =>
        last.markers?.workspace === 'missing' &&
        !last.reset &&
        'the workspace files are gone and Nod starts with an empty workspace without a word',
    },
    {
      id: 'V6-wslg',
      title: 'The WSLg folder that WSL names in XDG_RUNTIME_DIR is missing when Docker starts',
      keep: both,
      limit: 700_000,
      inject: loseWslg,
      between: loseWslg,
      heal: async (context) => {
        context.keeper.kill();
        await wsl(['--shutdown']);
      },
    },
    {
      id: 'V6-full',
      title: 'The guest disk is full',
      keep: both,
      limit: 700_000,
      inject: () =>
        inGuest(
          'df -h / | tail -1; fallocate -l "$(( $(df --output=avail -B1 / | tail -1) - 20000000 ))" /synthetic-filler || true; df -h / | tail -1',
        ),
      heal: () => inGuest('rm -f /synthetic-filler'),
      named: (result) => /space/i.test(`${result.message} ${result.reason}`),
    },
  ],
};

for (const fault of groups.data.filter(({ id }) => /^W1-(?!gone)/.test(id))) {
  const { inject } = fault;
  fault.inject = async (context) => {
    context.path = await diskFile();
    await inject(context);
  };
  fault.verify = ({ path }) => (existsSync(path) ? undefined : 'the old disk was deleted');
}

const tool = join(engine, 'windows-runtime\\bin\\docker.exe');
const manifest = join(engine, 'windows-runtime\\manifest.json');

async function damagedDiskKept(size) {
  const found = [];
  const search = async (folder, depth) => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const path = join(folder, entry.name);
      if (entry.isDirectory() && depth < 3) await search(path, depth + 1);
      else if (entry.isFile() && entry.name.includes('ext4.vhdx'))
        found.push({ path: path.slice(control.length), bytes: (await stat(path)).size });
    }
  };
  await search(control, 0);
  log(`  Disks in the profile: ${JSON.stringify(found)}`);
  return found.some(({ bytes }) => bytes === size) ? undefined : 'the damaged disk was not kept';
}

const wslService = async (name, start) => {
  await sh('sc.exe', ['config', name, 'start=', start]);
  if (start === 'disabled') await quiet(sh('net.exe', ['stop', name, '/y']));
};
const imageOptions =
  'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\wsl.exe';
const slowFlag = join(root, 'slow-started');
const slowWsl = join(root, 'slow-wsl.exe');
const shim = fileURLToPath(new URL('./shim/main.go', import.meta.url));

groups.services = [
  {
    id: 'S1',
    title: 'wsl.exe answers only 60 s after the first call of a start',
    keep: both,
    inject: async () => {
      await sh('go.exe', ['build', '-o', slowWsl, shim], {
        env: { GO111MODULE: 'off' },
        timeout: 300_000,
      });
      const key = `${imageOptions}\\nod-probe`;
      await sh('reg.exe', [
        'add',
        imageOptions,
        '/v',
        'UseFilter',
        '/t',
        'REG_DWORD',
        '/d',
        '1',
        '/f',
      ]);
      await sh('reg.exe', [
        'add',
        key,
        '/v',
        'FilterFullPath',
        '/d',
        join(system32, 'wsl.exe'),
        '/f',
      ]);
      await sh('reg.exe', ['add', key, '/v', 'Debugger', '/d', slowWsl, '/f']);
      await rm(slowFlag, { force: true });
      const started = Date.now();
      await wsl(['--status']);
      log(`  wsl.exe --status now takes ${Math.round((Date.now() - started) / 1000)} s.`);
      await rm(slowFlag, { force: true });
    },
    between: () => rm(slowFlag, { force: true }),
    after: () => sh('reg.exe', ['delete', imageOptions, '/f']),
  },
  {
    id: 'W8',
    title: 'The Hyper-V host compute service is disabled, then enabled again',
    keep: both,
    lifecycle: { handsOff: 400_000 },
    named: (result) =>
      ['virtualization', 'restart-windows'].includes(result.action) ||
      /vmcompute|Host Compute/i.test(result.message),
    inject: async () => {
      await wsl(['--shutdown']);
      await wslService('vmcompute', 'disabled');
    },
    heal: () => wslService('vmcompute', 'demand'),
  },
];

const withAutoRun = (command) =>
  ps(
    "New-Item -Path 'HKCU:\\Software\\Microsoft\\Command Processor' -Force | Out-Null; Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Command Processor' -Name AutoRun -Value $env:AUTORUN",
    { AUTORUN: command },
  );
const withoutAutoRun = () =>
  ps(
    "Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Command Processor' -Name AutoRun -ErrorAction SilentlyContinue",
  );
const small = join(root, 'db\\profile');
const smallState = join(small, 'database\\state.json');
const smallData = join(small, 'database\\data');
const computerFile = async () => {
  await mkdir(join(small, 'desktop-runtime'), { recursive: true });
  await writeFile(
    statePath(small),
    JSON.stringify({
      version: 1,
      distribution: distributionOf(small),
      password: randomBytes(32).toString('hex'),
      guest: 'a'.repeat(64),
      initializing: false,
    }),
  );
};
const row = { mode: 'database', dataRoot: small, keep: ['database'], row: true };
const settled = (result) => (result.pendingMove ? 'a second data move was scheduled' : undefined);
const fresh = { mode: 'database', keep: ['database'], mark: true };
const oldFolders = async () =>
  (await readdir(join(small, 'database'))).filter((name) => name !== 'data' && /data/.test(name));

groups.database = [
  ...[
    ['missing', () => rm(smallState)],
    ['empty', () => writeFile(smallState, '')],
    [
      'wrong-password',
      async () =>
        writeFile(
          smallState,
          JSON.stringify({ ...(await readJson(smallState)), password: 'a'.repeat(64) }),
        ),
    ],
  ].flatMap(([name, inject]) =>
    [false, true].map((computer) => ({
      ...row,
      id: `D2-${name}${computer ? '-with-computer' : ''}`,
      title: `database/state.json: ${name}${computer ? ', with desktop-runtime/state.json present' : ''}`,
      verify: (context) => settled(context.last),
      inject: async () => {
        await inject();
        if (computer) await computerFile();
      },
    })),
  ),
  {
    ...row,
    id: 'D3-version',
    title: 'PG_VERSION is missing from a complete data folder',
    inject: () => rm(join(smallData, 'PG_VERSION')),
  },
  {
    ...row,
    id: 'D3-control',
    title: 'PG_VERSION and global/pg_control are both missing',
    keep: [],
    inject: async () => {
      await rm(join(smallData, 'PG_VERSION'));
      await rm(join(smallData, 'global\\pg_control'));
    },
    verify: async () => {
      const kept = await oldFolders();
      log(`  Folders beside the database: ${kept.join(', ') || 'none'}`);
      return kept.length ? undefined : 'the old data folder was deleted';
    },
  },
  {
    ...fresh,
    id: 'D4-autorun-output',
    title: 'cmd.exe runs an AutoRun script that prints text and changes the folder',
    dataRoot: join(root, 'autorun-a\\profile'),
    inject: async () => {
      await writeFile(
        join(root, 'autorun.cmd'),
        '@echo off\r\necho synthetic manager\r\ncd /d C:\\\r\n',
      );
      await withAutoRun(`"${join(root, 'autorun.cmd')}"`);
    },
    after: withoutAutoRun,
  },
  {
    ...fresh,
    id: 'D4-autorun-exit',
    title: 'cmd.exe runs an AutoRun script that ends the shell with an error',
    dataRoot: join(root, 'autorun-b\\profile'),
    inject: () => withAutoRun('exit /b 1'),
    after: withoutAutoRun,
  },
  {
    ...fresh,
    id: 'D4-autorun-hard-exit',
    title: 'cmd.exe has an AutoRun command that closes the shell',
    dataRoot: join(root, 'autorun-c\\profile'),
    inject: () => withAutoRun('exit 1'),
    after: withoutAutoRun,
  },
  {
    ...fresh,
    id: 'D4-cyrillic',
    title: 'Cyrillic profile name on a drive without short names',
    dataRoot: join(root, 'Синтетический профиль\\nod\\profiles\\local'),
    inject: () => sh('fsutil.exe', ['8dot3name', 'set', 'C:', '1']),
  },
  {
    ...fresh,
    id: 'D4-cjk',
    title: 'Chinese profile name on a drive without short names',
    dataRoot: join(root, '合成用户\\nod\\profiles\\local'),
  },
  {
    ...fresh,
    id: 'D4-long',
    title: 'A profile path of 230 characters',
    dataRoot: join(
      root,
      'long',
      ...Array.from({ length: 7 }, () => 'synthetic-folder-name-0123'),
    ).padEnd(230, 'x'),
  },
  {
    ...fresh,
    id: 'D5-data-folder',
    title: 'A scanner holds a file of the new data folder until 5 s after initdb',
    dataRoot: join(root, 'held\\profile'),
    first: {
      during: async () => {
        const folder = join(root, 'held\\profile\\database');
        const name = await waitUntil(
          async () =>
            (await readdir(folder).catch(() => [])).find(
              (value) =>
                /^data\..*tmp$/.test(value) &&
                existsSync(join(folder, value, 'global\\pg_control')),
            ),
          { every: 20, limit: 120_000 },
        );
        const release = await hold(join(folder, name, 'PG_VERSION'), 'ReadWrite');
        await waitUntil(
          async () =>
            !(await sh('tasklist.exe', ['/FI', 'IMAGENAME eq initdb.exe'])).includes('initdb'),
          { limit: 120_000 },
        );
        await delay(5000);
        await release();
      },
    },
  },
  {
    ...fresh,
    id: 'W12-libpq',
    title: 'libpq.dll is missing from the Nod folder',
    dataRoot: join(root, 'libpq\\profile'),
    named: (result) => coded(result) && /libpq\.dll/i.test(result.message),
    inject: () => rename(library, `${library}.away`),
    heal: () => rename(`${library}.away`, library),
  },
  {
    ...fresh,
    id: 'W12-initdb',
    title: 'initdb.exe is blocked for this account',
    dataRoot: join(root, 'initdb\\profile'),
    named: (result) => coded(result) && /initdb/i.test(result.message),
    inject: () => sh('icacls.exe', [initdb, '/deny', '*S-1-1-0:(X)']),
    heal: () => sh('icacls.exe', [initdb, '/remove:d', '*S-1-1-0']),
  },
];
const library = join(engine, 'postgres\\bin\\libpq.dll');
const initdb = join(engine, 'postgres\\bin\\initdb.exe');

export { emptyC, filler, small };
