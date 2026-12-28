import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import {
  appendFile,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

delete process.env.PSModulePath;
const here = dirname(fileURLToPath(import.meta.url));
export const root = 'C:\\probe';
const spare = 'D:\\probe';
export const installed = join(process.env.LOCALAPPDATA, 'Programs\\nod');
export const engine = join(installed, 'resources\\engine');
export const app = join(installed, 'resources\\app');
export const pack = process.env.PROBE_PACK;
const system = (name) => join(process.env.SYSTEMROOT, 'System32', name);
const reports = resolve(here, '../probe-results');
const files = join(root, 'attempts');

export function sh(command, args = [], { input, timeout = 300_000, env, allow } = {}) {
  return new Promise((accept, reject) => {
    const guard = setTimeout(() => {
      child.kill();
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
      reject(new Error(`${basename(command)} ${args.join(' ').slice(0, 200)} did not end.`));
    }, timeout + 15_000);
    const child = execFile(
      command,
      args,
      {
        env: { ...process.env, WSL_UTF8: '1', ...env },
        timeout,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'buffer',
      },
      (error, stdout, stderr) => {
        clearTimeout(guard);
        const output = `${stdout}${stderr}`.replaceAll('\0', '').trim();
        if (error && !allow?.(error.code))
          reject(
            new Error(
              `${basename(command)} ${args.join(' ').slice(0, 200)} failed (${error.code ?? error.signal}): ${output.slice(-600)}`,
            ),
          );
        else accept(output);
      },
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export const ps = (script, env, options) =>
  sh(
    system('WindowsPowerShell\\v1.0\\powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `$ErrorActionPreference='Stop'; ${script}`,
    ],
    { env, ...options },
  );
export const wsl = (args, options) => sh(system('wsl.exe'), args, options);
export const quiet = (promise) => promise.catch((error) => log(`  note: ${error.message}`));
export const log = (line) => console.log(line);

export const distributionOf = (dataRoot) =>
  `nod-${createHash('sha256').update(resolve(dataRoot).toLowerCase()).digest('hex').slice(0, 12)}`;

export const guest = (dataRoot, script, options) =>
  wsl(['-d', distributionOf(dataRoot), '-u', 'root', '--exec', '/bin/bash', '-s'], {
    input: `set -e\n${script}\n`,
    ...options,
  });

export async function freeBytes(path) {
  const { bavail, bsize } = await statfs(path);
  return bavail * bsize;
}

export async function fill(path, leave) {
  const bytes = Math.floor((await freeBytes(dirname(path))) - leave);
  if (bytes > 0) await sh('fsutil.exe', ['file', 'createnew', path, String(bytes)]);
  log(
    `  ${dirname(path)} has ${Math.round((await freeBytes(dirname(path))) / 1024 ** 2)} MB free.`,
  );
}

export async function hold(path, share = 'None') {
  const child = spawn(
    system('WindowsPowerShell\\v1.0\\powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:HELD,'Open','Read',$env:SHARE); [Console]::Out.WriteLine('held'); $null=[Console]::In.ReadLine(); $f.Close()",
    ],
    { env: { ...process.env, HELD: path, SHARE: share }, windowsHide: true },
  );
  await new Promise((accept, reject) => {
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        output += chunk;
        if (output.includes('held')) accept();
      });
    child.once('exit', (code) => reject(new Error(`The file was not held (${code}): ${output}`)));
  });
  return async () => {
    child.stdin.end('\n');
    await new Promise((accept) =>
      child.exitCode === null ? child.once('exit', accept) : accept(),
    );
  };
}

export async function waitUntil(check, { limit = 60_000, every = 200 } = {}) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(every);
  }
}

export async function disk(dataRoot) {
  const value = await ps(
    "Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' -ErrorAction SilentlyContinue | Get-ItemProperty | Where-Object { $_.DistributionName -eq $env:NAME } | ForEach-Object { $_.BasePath }",
    { NAME: distributionOf(dataRoot) },
  );
  return value ? value.replace(/^\\\\\?\\/, '') : undefined;
}

export const forget = (dataRoot) =>
  ps(
    "Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' | Where-Object { (Get-ItemProperty $_.PSPath).DistributionName -eq $env:NAME } | Remove-Item -Recurse -Force",
    { NAME: distributionOf(dataRoot) },
  );

export const statePath = (dataRoot) => join(dataRoot, 'desktop-runtime\\state.json');
export const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

export async function stopEverything() {
  await quiet(
    ps(
      "Get-Process postgres,initdb,pg_ctl -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*\\resources\\engine\\postgres\\*' } | Stop-Process -Force -ErrorAction SilentlyContinue; exit 0",
    ),
  );
  await quiet(wsl(['--shutdown'], { timeout: 120_000 }));
}

const mirror = (from, to) =>
  sh(
    'robocopy.exe',
    [
      from,
      to,
      '/MIR',
      '/COPY:DAT',
      '/DCOPY:DAT',
      '/J',
      '/R:3',
      '/W:1',
      '/NFL',
      '/NDL',
      '/NP',
      '/NJH',
    ],
    {
      timeout: 900_000,
      allow: (code) => Number.isInteger(code) && code < 8,
    },
  );

export async function snapshot(dataRoot, name) {
  await stopEverything();
  const started = Date.now();
  const basePath = await disk(dataRoot);
  await mirror(dataRoot, join(spare, 'saved', name));
  log(`Saved ${name} in ${Math.round((Date.now() - started) / 1000)} s (disk in ${basePath}).`);
  return { dataRoot, name, basePath };
}

export async function restore({ dataRoot, name, basePath }) {
  await stopEverything();
  const started = Date.now();
  await quiet(forget(dataRoot));
  await mirror(join(spare, 'saved', name), dataRoot);
  await wsl(['--import-in-place', distributionOf(dataRoot), join(basePath, 'ext4.vhdx')]);
  await wsl(['--shutdown']);
  log(`Restored ${name} in ${Math.round((Date.now() - started) / 1000)} s.`);
}

export const events = (out) => {
  if (!existsSync(out)) return [];
  const content = readFileSync(out, 'utf8');
  return content
    .slice(0, content.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

const killTree = (pid) =>
  sh('taskkill.exe', ['/F', '/T', '/PID', String(pid)], { allow: () => true, timeout: 30_000 });

let sequence = 0;
export async function attempt(fault, label, options) {
  const { limit = 480_000, kill, during, onError, handsOff, limited = false, ...config } = options;
  await mkdir(files, { recursive: true });
  await mkdir(reports, { recursive: true });
  const id = `${String(++sequence).padStart(3, '0')}-${fault}-${label}`.replace(/[^\w-]+/g, '-');
  const out = join(files, `${id}.jsonl`);
  const path = join(files, `${id}.json`);
  await writeFile(path, JSON.stringify({ mode: 'runtime', engine, app, pack, out, ...config }));
  const node = process.execPath;
  const script = join(here, 'attempt.mjs');
  const freeGB = {};
  for (const drive of ['C:', 'D:'])
    freeGB[drive] = Math.round((await freeBytes(`${drive}\\`)) / 1024 ** 3);
  const child = limited
    ? spawn('runas.exe', ['/trustlevel:0x20000', `"${node}" "${script}" "${path}"`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    : spawn(node, [script, path], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => (output = `${output}${chunk}`.slice(-4000)));
  const pid = await waitUntil(() => events(out).find(({ kind }) => kind === 'started')?.pid, {
    limit: 60_000,
    every: 50,
  });
  if (!pid) {
    await killTree(child.pid);
    throw new Error(`The attempt did not start: ${output}`);
  }
  if (!limited) await ps(`& '${join(here, 'drop-admin-privileges.ps1')}' -ProcessId ${pid}`);
  await writeFile(`${out}.go`, '');
  const started = Date.now();
  const helper = during?.({ out, started });
  let outcome;
  let healed;
  for (;;) {
    const seen = events(out);
    const has = (kind) => seen.some((event) => event.kind === kind);
    if (has('closed') || has('harness-error')) break;
    if (kill && (await kill(seen, started))) {
      outcome = 'killed';
      await killTree(pid);
      break;
    }
    if (handsOff && !healed && has('error')) {
      await onError?.();
      healed = Date.now();
      log(`  The first error came. Waiting up to ${handsOff / 1000} s without a click.`);
    }
    if (healed && !has('ready') && Date.now() - Math.max(healed, seen.at(-1).at) > handsOff) {
      if (has('click')) {
        outcome = 'idle';
        await killTree(pid);
        break;
      }
      log('  Nothing happened, so the owner selects Try again.');
      await writeFile(`${out}.click`, '');
      healed = Date.now();
    }
    if (Date.now() - started > limit) {
      outcome = 'time-limit';
      await killTree(pid);
      break;
    }
    if (child.exitCode !== null && !limited && !has('closed')) {
      await delay(500);
      if (events(out).some(({ kind }) => kind === 'closed')) continue;
      outcome = 'crashed';
      break;
    }
    await delay(100);
  }
  await helper?.catch((error) => log(`  note: ${error.message}`));
  const seen = events(out);
  await copyFile(out, join(reports, `${id}.jsonl`)).catch(() => {});
  const ready = seen.find(({ kind }) => kind === 'ready');
  const errors = seen.filter(({ kind }) => ['error', 'start-error'].includes(kind));
  const problem = errors.at(-1) ?? seen.find(({ kind }) => kind === 'harness-error');
  if (seen.some(({ kind }) => kind === 'harness-error'))
    throw new Error(
      `The attempt broke: ${seen.find(({ kind }) => kind === 'harness-error').message}`,
    );
  const result = outcome ?? (ready ? 'ready' : 'error');
  const value = {
    fault,
    attempt: label,
    result,
    seconds: Math.round(((ready ?? seen.at(-1)).at - started) / 100) / 10,
    ...(ready && {
      markers: ready.markers,
      pendingMove: ready.pendingMove,
      clicked: ready.clicked,
    }),
    ...(problem && {
      stage: problem.stage,
      code: problem.code,
      step: problem.step,
      exitCode: problem.exitCode,
      wslCode: problem.wslCode,
      action: problem.action,
      reason: problem.reason,
      reset: problem.reset,
      offers: problem.offers,
      message: problem.message,
      causes: problem.causes,
      ...(!ready && problem.markers && { markers: problem.markers }),
    }),
    ...(errors.length > 1 && { errors: errors.length }),
    last: seen.filter(({ kind }) => kind === 'status').at(-1)?.message,
    ...(seen.some(({ kind }) => kind === 'close-error') && {
      closeError: seen.find(({ kind }) => kind === 'close-error').message,
    }),
    ...(outcome === 'crashed' && { output: output.slice(-800) }),
    freeGB,
  };
  log(JSON.stringify(value));
  await appendFile(join(reports, 'attempts.jsonl'), `${JSON.stringify(value)}\n`);
  return { ...value, events: seen, requests: seen.filter(({ kind }) => kind === 'request') };
}

export function release(name, patterns) {
  const folder = join(spare, 'packs', name);
  mkdirSync(folder, { recursive: true });
  execFileSync(
    'gh',
    [
      'release',
      'download',
      name,
      '--repo',
      process.env.GITHUB_REPOSITORY,
      '--dir',
      folder,
      '--skip-existing',
      ...patterns.flatMap((pattern) => ['--pattern', pattern]),
    ],
    { stdio: 'inherit' },
  );
  return folder;
}

export function builtPack(run) {
  const folder = join(spare, 'packs', run);
  const subject = readFileSync('probe/subject', 'utf8').trim();
  execFileSync(
    'gh',
    [
      'run',
      'download',
      run,
      '--repo',
      process.env.GITHUB_REPOSITORY,
      '--name',
      `startup-probe-windows-pack-${subject}`,
      '--dir',
      folder,
    ],
    { stdio: 'inherit' },
  );
  return folder;
}

export async function installWslAgain(engineFolder = engine) {
  const { installWsl } = await import(
    pathToFileURL(join(engineFolder, 'desktop/runtime/windows.mjs')).href
  );
  const run = (args) => () =>
    new Promise((accept, reject) =>
      execFile(
        system('wsl.exe'),
        args,
        { env: { ...process.env, WSL_UTF8: '1' }, timeout: 900_000, windowsHide: true },
        (error, stdout, stderr) =>
          error
            ? reject(Object.assign(error, { message: `${stdout}${stderr}`, exitCode: error.code }))
            : accept(`${stdout}${stderr}`),
      ),
    );
  for (const [name, action] of [
    ["Nod's own Install WSL", () => installWsl()],
    ['wsl --install --no-distribution', run(['--install', '--no-distribution'])],
    ['wsl --install', run(['--install'])],
  ]) {
    const started = Date.now();
    const answer = await action().then(
      (output) => `exit 0 ${output ?? ''}`,
      (error) => `exit ${error.exitCode} ${error.message}`,
    );
    const version = await wsl(['--version'], { allow: () => true });
    const works = /WSL version/.test(version);
    log(
      `  ${name}: ${answer.replaceAll('\0', '').replace(/\s+/g, ' ').slice(0, 400)} (${Math.round((Date.now() - started) / 1000)} s). WSL ${works ? 'is installed' : 'is still missing'}.`,
    );
    if (works) return name;
  }
}

export async function report(value) {
  await mkdir(reports, { recursive: true });
  log(`RESULT ${JSON.stringify(value)}`);
  await appendFile(join(reports, 'results.jsonl'), `${JSON.stringify(value)}\n`);
}

export async function secondDrive(letter, { size = 24_576, format = 'ntfs' } = {}) {
  const file = join(spare, `drive-${letter}.vhdx`);
  const script = async (lines) => {
    const path = join(root, `diskpart-${randomBytes(4).toString('hex')}.txt`);
    await writeFile(path, `${lines.join('\r\n')}\r\n`);
    try {
      return await sh('diskpart.exe', ['/s', path], { timeout: 180_000 });
    } finally {
      await rm(path, { force: true });
    }
  };
  await mkdir(spare, { recursive: true });
  await script([
    `create vdisk file="${file}" maximum=${size} type=expandable`,
    `select vdisk file="${file}"`,
    'attach vdisk',
    'create partition primary',
    `format fs=${format} quick label=probe`,
    `assign letter=${letter}`,
  ]);
  const drive = {
    path: `${letter}:\\`,
    detach: () => script([`select vdisk file="${file}"`, 'detach vdisk']),
    attach: async () => {
      await script([`select vdisk file="${file}"`, 'attach vdisk']);
      if (!(await waitUntil(() => existsSync(drive.path), { limit: 15_000 })))
        await script([
          `select vdisk file="${file}"`,
          'select partition 1',
          `assign letter=${letter}`,
        ]);
    },
    remove: async () => {
      await quiet(drive.detach());
      await rm(file, { force: true });
    },
  };
  return drive;
}

export {
  basename,
  delay,
  dirname,
  existsSync,
  join,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
};
