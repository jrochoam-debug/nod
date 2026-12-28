import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { appendFile, cp } from 'node:fs/promises';
import { dirname as folderOf } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  app,
  attempt,
  delay,
  distributionOf,
  engine,
  existsSync,
  hold,
  installWslAgain,
  installed,
  join,
  log,
  mkdir,
  ps,
  quiet,
  readFile,
  readJson,
  release,
  rm,
  root,
  sh,
  stat,
  stopEverything,
  waitUntil,
  writeFile,
  wsl,
} from './harness.mjs';
import { syntheticModel } from './model.mjs';

const here = folderOf(fileURLToPath(import.meta.url));
const profile = join(process.env.APPDATA, 'nod\\profiles\\local');
const folder = join(root, 'app');
const logFile = join(profile, 'logs\\startup.log');
const runtimePack = 'nod-Runtime-win32-x64.tar.gz';
const both = ['database', 'workspace'];

const lines = (file = logFile) =>
  existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : [];
const openNod = () =>
  spawn(join(installed, 'nod.exe'), [], { detached: true, stdio: 'ignore', windowsHide: false })
    .on('error', (error) => log(`  Nod could not be opened: ${error.message}`))
    .unref();
const events = () =>
  existsSync(join(folder, 'events.jsonl'))
    ? readFileSync(join(folder, 'events.jsonl'), 'utf8')
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line))
    : [];
const running = async () =>
  (await sh('tasklist.exe', ['/FI', 'IMAGENAME eq nod.exe', '/FO', 'CSV', '/NH'])).includes(
    'nod.exe',
  );

async function observe(target = app) {
  const main = join(target, 'main\\main.mjs');
  await mkdir(folder, { recursive: true });
  await cp(join(here, 'observer.mjs'), join(folder, 'observer.mjs'));
  if (!(await readFile(main, 'utf8')).includes('observer.mjs'))
    await appendFile(
      main,
      `\nimport ${JSON.stringify(pathToFileURL(join(folder, 'observer.mjs')).href)};\n`,
    );
}

const view = (seen) =>
  (seen.filter(({ kind }) => kind === 'windows').at(-1)?.windows ?? []).filter(
    ({ visible }) => visible,
  );
function state(fresh, seen) {
  const has = (pattern) => fresh.some((line) => pattern.test(line));
  return {
    fresh,
    seen,
    prepared: has(/Local runtime prepared\./),
    listening: has(/Background service step: listening/),
    failures: fresh.filter((line) =>
      /Startup failed|Local runtime failed|Database failed|window failed to open|Engine exited/.test(
        line,
      ),
    ),
    window: view(seen).some(({ page }) => page.startsWith('engine')),
    windows: view(seen),
  };
}
const complete = ({ prepared, listening, window }) => prepared && listening && window;

async function launch(fault, label, options = {}) {
  const {
    config = {},
    until = complete,
    limit = 480_000,
    during,
    open = openNod,
    observed = true,
    file,
  } = options;
  await mkdir(folder, { recursive: true });
  await rm(join(folder, 'events.jsonl'), { force: true });
  await writeFile(join(folder, 'config.json'), JSON.stringify(config));
  const before = lines(file).length;
  const started = Date.now();
  const clock = performance.now();
  const elapsed = () => performance.now() - clock;
  log(`  Opening Nod: ${label}.`);
  await open();
  const helper = during?.();
  const times = {};
  let current = state([], []);
  let done = false;
  while (elapsed() < limit) {
    current = state(lines(file).slice(before), events());
    for (const name of ['prepared', 'listening', 'window'])
      if (current[name]) times[name] ??= Math.round(elapsed() / 1000);
    if ((done = await until(current))) break;
    await delay(1000);
  }
  await helper?.catch((error) => log(`  note: ${error.message}`));
  const value = {
    fault,
    attempt: label,
    result: done ? 'ready' : 'time-limit',
    seconds: Math.round(elapsed() / 1000),
    times,
    alive: await running(),
    failures: current.failures.map((line) => line.slice(0, 260)).slice(0, 6),
    windows: current.windows.map(({ page, text }) => `${page}: ${text.slice(0, 420)}`),
    observed: observed
      ? current.seen
          .filter(({ kind }) => !['windows', 'main'].includes(kind))
          .map(
            ({ at: _at, up, kind, ...rest }) =>
              `${Math.round(up / 1000)}s ${kind} ${JSON.stringify(rest)}`,
          )
          .slice(0, 14)
      : undefined,
  };
  log(JSON.stringify(value));
  if (!done)
    log(
      `  Startup log: ${JSON.stringify(current.fresh.slice(-30).map((line) => line.slice(0, 240)))}`,
    );
  return { ...value, state: current };
}

async function quit(
  ask = () =>
    sh(join(installed, 'nod.exe'), ['--quit'], { timeout: 60_000, allow: () => true }).catch(
      () => {},
    ),
) {
  if (await running()) await ask();
  if (await waitUntil(async () => !(await running()), { limit: 150_000, every: 1000 })) return;
  log('  Nod did not quit in 150 s, so it is closed by force.');
  await sh('taskkill.exe', ['/F', '/T', '/IM', 'nod.exe'], { allow: () => true });
}

async function request(method, path, body) {
  const id = randomBytes(4).toString('hex');
  await writeFile(join(folder, 'command.json'), JSON.stringify({ id, method, path, body }));
  const reply = join(folder, `reply-${id}.json`);
  if (!(await waitUntil(() => existsSync(reply), { limit: 90_000 })))
    return { error: 'The app did not answer.' };
  await delay(200);
  return readJson(reply);
}

const settingsPath = join(profile, 'settings.json');
async function finished(fault) {
  await observe();
  const first = await launch(fault, 'first setup', {
    limit: 700_000,
    until: ({ prepared, listening }) => prepared && listening,
  });
  if (first.result !== 'ready')
    throw new Error(`The first setup failed: ${JSON.stringify(first).slice(0, 900)}`);
  await delay(3000);
  await quit();
  await writeFile(
    settingsPath,
    JSON.stringify({ ...(await readJson(settingsPath)), onboardingPreferenceStep: 'complete' }),
  );
  const { ownerId } = await readJson(join(profile, 'profile.json'));
  const marked = await attempt(fault, 'mark', { dataRoot: profile, mark: true, owner: ownerId });
  if (!both.every((name) => marked.markers?.[name] === 'present'))
    throw new Error('The markers could not be written.');
  return { ownerId, first };
}
const kept = async (fault) => {
  await stopEverything();
  const value = await attempt(fault, 'check', { dataRoot: profile });
  return {
    value,
    ok: both.every((name) => value.markers?.[name] === 'present'),
    lost: Object.values(value.markers ?? {}).includes('missing'),
  };
};
const summary = ({
  attempt: label,
  result,
  seconds,
  times,
  failures,
  windows,
  observed,
  alive,
}) => ({
  attempt: label,
  result,
  seconds,
  markers: undefined,
  message: JSON.stringify({ times, alive, failures, windows, observed }),
});

export const apps = {};

apps['app-k4'] = [
  {
    id: 'K4',
    title:
      'wsl --shutdown while Nod is ready, then a workspace command and a browser page from chat',
    run: async () => {
      await finished('K4');
      const model = await syntheticModel();
      const notes = [];
      const launched = await launch('K4', 'second start');
      if (launched.result !== 'ready') throw new Error('The second start failed.');
      const added = await request('POST', '/api/models/endpoints', { url: model.url });
      if (added.status !== 200)
        throw new Error(`The synthetic model was refused: ${JSON.stringify(added).slice(0, 600)}`);
      const connection = JSON.parse(added.text).connections?.find(({ models }) =>
        models?.some(({ id }) => id === 'synthetic-model'),
      );
      if (connection) {
        const chosen = connection.models.find(({ id }) => id === 'synthetic-model');
        const selected = await request('PUT', '/api/models/selection', {
          connectionId: connection.id,
          modelId: chosen.id,
          effort: chosen.efforts?.[0] ?? 'medium',
        });
        log(
          `  Model selection: ${selected.status} ${selected.status === 200 ? '' : selected.text?.slice(0, 300)}`,
        );
      } else log(`  Models: ${added.text.slice(0, 600)}`);
      let number = 0;
      const ask = async () => {
        const wanted = String(++number);
        const started = Date.now();
        const sent = await request('POST', '/api/messages', {
          text: `Please run probe ${wanted}`,
          attachmentIds: [],
        });
        if (sent.status !== 200) log(`  Message ${wanted}: ${JSON.stringify(sent).slice(0, 400)}`);
        const reply = await waitUntil(
          () => model.seen.find((entry) => entry.wanted === wanted && entry.results.length),
          { limit: 150_000, every: 500 },
        );
        if (!reply)
          log(
            `  Requests to the synthetic model: ${JSON.stringify(model.seen.slice(-6).map(({ tools, ...entry }) => ({ ...entry, tools: tools.length > 12 ? tools.length : tools }))).slice(0, 4000)}`,
          );
        const output = reply?.results.join(' ') ?? '<no tool result in 150 s>';
        const command = output.includes(`command-${wanted}`) && output.includes('synthetic');
        const page = /Example Domain|example\.com/i.test(output.split('nod_browser: ')[1] ?? '');
        const note = `message ${wanted} after ${Math.round((Date.now() - started) / 1000)} s: command ${command ? 'ok' : 'failed'}, page ${page ? 'ok' : 'failed'}`;
        log(`  ${note} | ${output.replace(/\s+/g, ' ').slice(0, 900)}`);
        notes.push(note);
        return { command, page };
      };
      const control = await ask();
      if (!control.command || !control.page)
        throw new Error(`The control failed before the fault: ${notes.at(-1)}`);
      const from = lines().length;
      await wsl(['--shutdown']);
      log('  WSL was shut down.');
      const started = Date.now();
      let good;
      let firstAnswer;
      while (!good && Date.now() - started < 420_000) {
        const value = await ask();
        firstAnswer ??= value;
        good = value.command && value.page && Math.round((Date.now() - started) / 1000);
        if (!good) await delay(20_000);
      }
      const again = lines()
        .slice(from)
        .filter((line) => /Preparing local runtime|Local runtime|lost/i.test(line))
        .map((line) => line.slice(0, 200));
      log(`  Startup log after the shutdown: ${JSON.stringify(again)}`);
      await quit();
      model.close();
      const { ok, lost, value } = await kept('K4');
      return [
        lost ? 'data-lost' : good && ok ? 'repaired' : 'stuck',
        [
          ...notes.slice(0, 2),
          notes.length > 2 && `${notes.length - 2} more messages, the last one: ${notes.at(-1)}`,
          good
            ? `both worked ${good} s after the shutdown`
            : 'never worked again without restarting Nod',
          `log after the shutdown: ${again.join(' | ') || 'nothing'}`,
        ]
          .filter(Boolean)
          .join('; '),
        [summary(launched), value],
      ];
    },
  },
];

const wholeApp = (group, id, title, { inject, config, limit = 420_000, check }) => {
  apps[group] = [
    {
      id,
      title,
      run: async () => {
        const context = await finished(id);
        await inject?.(context);
        const launched = await launch(id, 'with the fault', { config, limit });
        await delay(5000);
        const alive = await running();
        const problem = launched.result === 'ready' ? await check?.(context, launched) : undefined;
        await quit();
        let second;
        if (launched.result !== 'ready') {
          second = await launch(id, 'started again', { limit: 300_000 });
          await quit();
        }
        const { ok, lost, value } = await kept(id);
        const windowClosed = launched.state.seen.filter(
          ({ kind }) => kind === 'window-closed',
        ).length;
        return [
          lost
            ? 'data-lost'
            : launched.result === 'ready' && alive && ok && !problem
              ? 'repaired'
              : 'stuck',
          [
            problem,
            launched.result !== 'ready' && 'not ready without a click',
            windowClosed && `${windowClosed} window(s) closed on the way`,
            second && `after starting Nod again: ${second.result}`,
          ]
            .filter(Boolean)
            .join('; '),
          [summary(launched), second && summary(second), value].filter(Boolean),
        ];
      },
    },
  ];
};
const sameOwner = async ({ ownerId }, launched) => {
  const now = (await readJson(join(profile, 'profile.json')).catch(() => ({}))).ownerId;
  if (now !== ownerId) return 'Nod opened with another owner, so the conversations are gone';
  if (launched.state.windows.some(({ page }) => /onboarding/.test(page)))
    return 'Nod shows the first setup again';
};
wholeApp(
  'app-d7-files',
  'D7-settings',
  'settings.json is empty and preferences.json is NUL-filled',
  {
    inject: async () => {
      await writeFile(settingsPath, '');
      await writeFile(join(profile, 'preferences.json'), Buffer.alloc(300));
    },
    check: sameOwner,
  },
);
wholeApp('app-d7-preferences', 'D7-preferences', 'preferences.json is NUL-filled', {
  inject: () => writeFile(join(profile, 'preferences.json'), Buffer.alloc(300)),
  check: sameOwner,
});
wholeApp('app-d7-profile', 'D7-profile', 'profile.json was cut in half', {
  inject: async () => {
    const path = join(profile, 'profile.json');
    const text = await readFile(path, 'utf8');
    await writeFile(path, text.slice(0, Math.floor(text.length / 2)));
  },
  check: sameOwner,
});
wholeApp('app-d7-key', 'D7-key', 'The saved vault key can no longer be decrypted', {
  inject: async () => {
    const saved = await readJson(settingsPath);
    log(`  Saved secrets: ${Object.keys(saved.secrets).join(', ')}`);
    saved.secrets.vaultKey = Buffer.concat([Buffer.from('v10'), randomBytes(75)]).toString(
      'base64',
    );
    await writeFile(settingsPath, JSON.stringify(saved));
  },
  check: sameOwner,
});
wholeApp('app-d8-port', 'D8-port', 'Windows reserves the engine port after Nod chose it', {
  config: { reservePort: true },
});
wholeApp('app-d8-exit', 'D8-exit', 'The background service exits once before it is ready', {
  config: { exitOnce: true },
});
wholeApp('app-d8-page', 'D8-page', 'The page is blocked for 60 s', { config: { slowPage: true } });

const setupFile = join(process.cwd(), 'probe-setup\\nod-Setup-x64.exe');
const install = async (path) => {
  const started = Date.now();
  await sh(path, ['/S', `/D=${installed}`], { timeout: 900_000 });
  log(`  Installed ${path} in ${Math.round((Date.now() - started) / 1000)} s.`);
};
async function installOld(tag) {
  log(`Installing ${tag}.`);
  const source = release(tag, ['nod-Setup-x64.exe', runtimePack]);
  await install(join(source, 'nod-Setup-x64.exe'));
}
const psql = (sql) =>
  sh('wsl.exe', [
    '-d',
    distributionOf(profile),
    '-u',
    'root',
    '--exec',
    '/usr/local/bin/docker',
    'exec',
    `nod-postgres-${distributionOf(profile).slice(4)}`,
    'psql',
    '-U',
    'nod',
    '-d',
    'nod',
    '-tAc',
    sql,
  ]);
const inWorkspace = (script) =>
  sh('wsl.exe', [
    '-d',
    distributionOf(profile),
    '-u',
    'root',
    '--exec',
    '/usr/local/bin/docker',
    'exec',
    '--user',
    'node',
    `nod-workspace-${distributionOf(profile).slice(4)}`,
    'sh',
    '-c',
    script,
  ]);
const skip = (group, id, tag, slow) => {
  apps[group] = [
    {
      id,
      title: slow
        ? `Update from ${tag} on a slow PC: one CPU, a constant disk writer, Defender on${slow.clock ? ', and the clock moves 15 minutes' : ''}`
        : `Update from ${tag} straight to the subject, with data`,
      old: tag,
      run: async () => {
        await installOld(tag);
        let first;
        for (let number = 1; number <= 3 && first?.result !== 'ready'; number++) {
          if (number > 1) await quit();
          first = await launch(id, `first setup on ${tag} (${number})`, {
            limit: 480_000,
            observed: false,
            until: ({ prepared }) => prepared,
          });
        }
        if (first.result !== 'ready')
          throw new Error(`The setup on ${tag} failed: ${JSON.stringify(first).slice(0, 900)}`);
        await delay(20_000);
        await inWorkspace('echo synthetic > /workspace/probe-marker && sync');
        const inside = !existsSync(join(profile, 'database\\state.json'));
        if (inside) {
          await waitUntil(
            () =>
              psql('SELECT 1').then(
                () => true,
                () => false,
              ),
            { limit: 120_000, every: 2000 },
          );
          await psql('CREATE TABLE probe_marker (value integer NOT NULL)');
          await psql('INSERT INTO probe_marker VALUES (42)');
        }
        await quit();
        await stopEverything();
        if (!inside) {
          const marked = await attempt(id, 'mark', { dataRoot: profile, mark: true, app });
          if (marked.markers?.database !== 'present')
            throw new Error('The database marker could not be written.');
        }
        await writeFile(
          settingsPath,
          JSON.stringify({
            ...(await readJson(settingsPath)),
            onboardingPreferenceStep: 'complete',
          }),
        );
        log(`  Data is ${inside ? 'inside the computer' : 'on the PC'}.`);
        await install(setupFile);
        await observe();
        const load = slow && (await slowDown(slow));
        const updated = await launch(id, 'first start after the update', {
          limit: slow ? 1_500_000 : 700_000,
          until: slow ? complete : ({ prepared, listening }) => prepared && listening,
          open: load?.open,
          during: load?.during,
        }).finally(() => load?.stop());
        const alive = await running();
        await quit();
        const { ok, lost, value } = await kept(id);
        return [
          lost ? 'data-lost' : updated.result === 'ready' && alive && ok ? 'repaired' : 'stuck',
          [
            `data was ${inside ? 'inside the computer' : 'on the PC'}`,
            updated.failures.length && `failures: ${updated.failures.join(' | ').slice(0, 500)}`,
          ]
            .filter(Boolean)
            .join('; '),
          [summary(first), summary(updated), value],
        ];
      },
    },
  ];
};
skip('app-h3-0100', 'H3-0.10.0', 'nod-v0.10.0');
skip('app-h3-01017', 'H3-0.10.17', 'nod-v0.10.17');
skip('app-s2', 'S2', 'nod-v0.11.3', { clock: true });
skip('app-s2-slow', 'S2-slow', 'nod-v0.11.3', { clock: false });

async function slowDown({ clock: moves }) {
  const file = join(root, 'disk-writer.bin');
  const writer = spawn(
    process.execPath,
    [
      '-e',
      "const { openSync, writeSync, fsyncSync } = require('node:fs'); const file = openSync(process.argv[1], 'w'); const block = Buffer.alloc(16 * 1024 * 1024, 7); for (let index = 0; ; index = (index + 1) % 128) { writeSync(file, block, 0, block.length, index * block.length); if (index % 8 === 0) fsyncSync(file); }",
      file,
    ],
    { stdio: 'ignore', windowsHide: true },
  );
  let moved = false;
  const clock = (minutes) => ps(`Set-Date -Date (Get-Date).AddMinutes(${minutes}) | Out-Null`);
  return {
    open: () =>
      new Promise((accept, reject) =>
        spawn(
          'cmd.exe',
          ['/d', '/s', '/c', `"start "" /affinity 1 "${join(installed, 'nod.exe')}""`],
          { stdio: 'ignore', windowsVerbatimArguments: true },
        )
          .once('error', reject)
          .once('exit', accept),
      ),
    during: async () => {
      if (!moves) return;
      await delay(25_000);
      await clock(15);
      moved = true;
      log('  The clock moved 15 minutes forward.');
      await delay(45_000);
      await clock(-15);
      moved = false;
      log('  The clock is right again.');
    },
    stop: async () => {
      writer.kill();
      if (moved) await clock(-15);
      await rm(file, { force: true });
    },
  };
}

const previous = join(installed, 'previous-resources');
const pages = join(installed, 'resources\\engine\\src\\shared\\app-pages.json');
const installerRunning = async () =>
  (await sh('tasklist.exe', ['/FI', 'IMAGENAME eq nod-Setup-x64.exe', '/NH'])).includes(
    'nod-Setup',
  );
const interrupted = (group, id, title, { before, during, open }) => {
  apps[group] = [
    {
      id,
      title,
      run: async () => {
        await finished(id);
        const oldFiles = join(installed, 'resources\\probe-old-files');
        await writeFile(oldFiles, '');
        const directory = join(process.env.LOCALAPPDATA, 'nod\\updates\\999.0.1');
        await mkdir(directory, { recursive: true });
        await cp(setupFile, join(directory, 'nod-Setup-x64.exe'));
        await writeFile(
          join(profile, 'update-resume.json'),
          JSON.stringify({ version: '999.0.1', path: '/', hidden: false }),
        );
        const { startWindowsInstall } = await import(
          pathToFileURL(join(app, 'main/windows-update.mjs')).href
        );
        const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], {
          stdio: 'ignore',
        });
        const from = lines().length;
        const release = await before?.();
        await startWindowsInstall({
          directory,
          appPath: join(installed, 'nod.exe'),
          pid: old.pid,
          systemRoot: process.env.SYSTEMROOT,
          relaunch: true,
        });
        const started = Date.now();
        if (!(await waitUntil(installerRunning, { limit: 90_000, every: 100 })))
          throw new Error('The installer never started.');
        await during?.();
        await waitUntil(async () => !(await installerRunning()), { limit: 300_000, every: 500 });
        log(
          `  The installer ended after ${Math.round((Date.now() - started) / 1000)} s. resources: ${existsSync(join(installed, 'resources'))}, complete: ${existsSync(pages)}, previous-resources: ${existsSync(previous)}, files: ${existsSync(oldFiles) ? 'old' : existsSync(pages) ? 'new' : 'broken'}.`,
        );
        const outcome = existsSync(oldFiles) ? 'old' : existsSync(pages) ? 'new' : 'broken';
        await release?.();
        const byItself = await waitUntil(running, { limit: 60_000, every: 1000 });
        log(`  Nod ${byItself ? 'opened by itself' : 'did not open by itself'}.`);
        const fresh = () => lines().slice(from);
        const up = () => fresh().some((line) => /Background service step: listening/.test(line));
        let owner = false;
        if (!byItself && open !== false) {
          owner = true;
          openNod();
          log('  The owner opens Nod.');
        }
        const ready = await waitUntil(up, { limit: 300_000, every: 1000 });
        await delay(5000);
        const alive = await running();
        const shown = view(events().filter(({ at }) => at > started));
        if (shown.length) log(`  Windows: ${JSON.stringify(shown).slice(0, 1200)}`);
        const updates = fresh()
          .filter((line) => /update|install/i.test(line))
          .map((line) => line.slice(0, 240));
        log(`  Update lines: ${JSON.stringify(updates)}`);
        log(
          `  Log: ${JSON.stringify(
            fresh()
              .map((line) => line.slice(0, 160))
              .slice(0, 25),
          )}`,
        );
        await quit();
        const files = existsSync(pages);
        let after;
        if (!files) {
          log('  The installed files are incomplete, so the owner runs the installer again.');
          await install(join(directory, 'nod-Setup-x64.exe')).catch((error) =>
            log(`  note: ${error.message}`),
          );
          after = existsSync(pages);
        }
        const { ok, lost } = existsSync(pages) ? await kept(id) : { ok: false, lost: false };
        const applied = updates.some((line) => /applied/.test(line));
        const told = shown.some(({ text }) => /updat/i.test(text));
        return [
          lost
            ? 'data-lost'
            : ready && alive && ok && byItself && (outcome === 'new' || told)
              ? 'repaired'
              : 'stuck',
          [
            `the installer left ${outcome} files`,
            byItself ? 'Nod opened by itself' : owner ? 'the owner had to open Nod' : '',
            ready ? 'the service ran' : 'the service never ran',
            files
              ? ''
              : `installed files incomplete${after ? ', running the installer again repaired them' : ''}`,
            outcome !== 'new' &&
              `the failed update is ${told ? 'shown to the owner' : applied ? 'stated only in the log' : 'stated nowhere'}`,
          ]
            .filter(Boolean)
            .join('; '),
          [],
        ];
      },
    },
  ];
};
const killInstaller = async () => {
  log(
    (await sh('taskkill.exe', ['/F', '/IM', 'nod-Setup-x64.exe'], { allow: () => true })).slice(
      0,
      200,
    ),
  );
};
interrupted(
  'app-w13-held',
  'W13-held',
  'A program holds a file in the Nod folder during an update',
  {
    before: () => hold(pages, 'Read'),
  },
);
interrupted(
  'app-w13-renamed',
  'W13-renamed',
  'The installer is killed right after it moved the old files',
  {
    during: async () => {
      await waitUntil(() => existsSync(previous), { limit: 120_000, every: 10 });
      await killInstaller();
    },
  },
);
interrupted(
  'app-w13-extracting',
  'W13-extracting',
  'The installer is killed while it extracts the new files',
  {
    during: async () => {
      await waitUntil(
        () => existsSync(join(installed, 'resources\\engine')) && existsSync(previous),
        { limit: 120_000, every: 10 },
      );
      await delay(3000);
      await killInstaller();
    },
  },
);
interrupted('app-w13-opened', 'W13-opened', 'The owner opens Nod 2 s after the installer starts', {
  during: async () => {
    await delay(2000);
    log(`  Opening Nod while the installer works (resources: ${existsSync(pages)}).`);
    openNod();
  },
});

const account = 'probeuser';
const home = `C:\\Users\\${account}`;
const desk = join(root, 'user');
const secret = `${randomBytes(18).toString('base64')}aA1!`;
let scripts = 0;
async function asUser(command, wait) {
  const path = join(desk, `${++scripts}.cmd`);
  const done = `${path}.done`;
  await writeFile(
    path,
    [
      '@echo off',
      ...Object.entries({
        USERPROFILE: home,
        HOMEDRIVE: 'C:',
        HOMEPATH: home.slice(2),
        APPDATA: `${home}\\AppData\\Roaming`,
        LOCALAPPDATA: `${home}\\AppData\\Local`,
        TEMP: `${home}\\AppData\\Local\\Temp`,
        TMP: `${home}\\AppData\\Local\\Temp`,
        USERNAME: account,
        GH_TOKEN: '',
        PROBE_PASSWORD: '',
        PSModulePath: '',
      }).map(([name, value]) => `set "${name}=${value}"`),
      command,
      `echo %ERRORLEVEL%> "${done}"`,
      '',
    ].join('\r\n'),
  );
  const starter = spawn(
    join(process.env.SYSTEMROOT, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $c = New-Object System.Management.Automation.PSCredential(($env:COMPUTERNAME + '\\' + $env:ACCOUNT), (ConvertTo-SecureString $env:PROBE_PASSWORD -AsPlainText -Force)); Start-Process -Credential $c -LoadUserProfile -WorkingDirectory $env:DESK -FilePath \"$env:SYSTEMROOT\\System32\\cmd.exe\" -ArgumentList '/d','/c',$env:SCRIPT",
    ],
    {
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        ACCOUNT: account,
        PROBE_PASSWORD: secret,
        DESK: desk,
        SCRIPT: path,
      },
    },
  );
  await new Promise((accept, reject) => {
    starter.once('error', reject);
    starter.once('exit', (code) =>
      code === 0 ? accept() : reject(new Error(`The other account could not start (${code}).`)),
    );
  });
  if (!(await waitUntil(() => existsSync(done), { limit: wait ?? 60_000 })))
    throw new Error(`The other account did not finish: ${command.slice(0, 120)}`);
  await delay(200);
  return Number((await readFile(done, 'utf8')).trim());
}

apps['app-w9'] = [
  {
    id: 'W9',
    title:
      'WSL is not installed and the account has no administrator rights; the prompt is refused, Nod is opened again, then an administrator installs WSL',
    run: async () => {
      const target = `${home}\\AppData\\Local\\Programs\\nod`;
      const place = `${home}\\AppData\\Roaming\\nod\\profiles\\local`;
      const file = join(place, 'logs\\startup.log');
      const marker = join(place, 'wsl-install.json');
      for (const path of [desk, folder]) {
        await mkdir(path, { recursive: true });
        await sh('icacls.exe', [path, '/grant', '*S-1-5-32-545:(OI)(CI)M']);
      }
      const source = join(desk, 'setup');
      await mkdir(source, { recursive: true });
      await cp(setupFile, join(source, 'nod-Setup-x64.exe'));
      await cp(process.env.PROBE_PACK, join(source, runtimePack));
      const policies = "'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System'";
      log(
        await ps(
          `Set-ItemProperty ${policies} ConsentPromptBehaviorUser 0 -Type DWord; Get-ItemProperty ${policies} | Select-Object EnableLUA, ConsentPromptBehaviorAdmin, ConsentPromptBehaviorUser, PromptOnSecureDesktop | ConvertTo-Json -Compress`,
        ),
      );
      await ps(
        'New-LocalUser -Name $env:ACCOUNT -Password (ConvertTo-SecureString $env:PROBE_PASSWORD -AsPlainText -Force) | Out-Null; Add-LocalGroupMember -SID S-1-5-32-545 -Member $env:ACCOUNT',
        { ACCOUNT: account, PROBE_PASSWORD: secret },
      );
      log(await wsl(['--uninstall'], { allow: () => true }));
      const code = await asUser(`"${source}\\nod-Setup-x64.exe" /S /D=${target}`, 900_000);
      log(`Installed for the other account (exit ${code}): ${existsSync(join(target, 'nod.exe'))}`);
      await asUser(
        `whoami /groups > "${desk}\\groups.txt" & wsl.exe --status > "${desk}\\status.txt" 2>&1`,
      );
      log(
        `Administrator: ${/S-1-5-32-544/.test(await readFile(join(desk, 'groups.txt'), 'utf8'))}. WSL: ${(await readFile(join(desk, 'status.txt'), 'utf8')).replaceAll('\0', '').replace(/\s+/g, ' ').slice(0, 300)}`,
      );
      await observe(join(target, 'resources\\app'));
      await mkdir(place, { recursive: true });
      await writeFile(
        join(place, 'settings.json'),
        JSON.stringify({
          version: 2,
          theme: 'system',
          launchAtLogin: false,
          notifications: false,
          onboardingPreferenceStep: 'launchAtLogin',
          secrets: {},
          welcome: { usageData: false, continued: true, acknowledged: true },
        }),
      );
      const open = () => asUser(`start "" "${target}\\nod.exe"`);
      const close = () => asUser(`"${target}\\nod.exe" --quit`, 90_000).catch(() => {});
      const asked = () => readJson(marker).catch(() => ({}));
      const settled = ({ window, windows }) => {
        const text = windows.map((item) => item.text).join(' ');
        return window && /WSL/.test(text) && !/Checking|Preparing/.test(text);
      };
      const first = await launch('W9', 'first start', {
        open,
        file,
        limit: 240_000,
        until: settled,
      });
      await delay(30_000);
      const before = await asked();
      const shown = view(events());
      log(`  Marker: ${JSON.stringify(before)}; windows: ${JSON.stringify(shown).slice(0, 1500)}`);
      await quit(close);
      const second = await launch('W9', 'second start', {
        open,
        file,
        limit: 240_000,
        until: settled,
      });
      await delay(30_000);
      const after = await asked();
      const again = view(events());
      log(`  Marker: ${JSON.stringify(after)}; windows: ${JSON.stringify(again).slice(0, 1500)}`);
      const from = lines(file).length;
      const by = await installWslAgain(join(target, 'resources\\engine'));
      log(`  An administrator installed WSL with: ${by ?? 'nothing worked'}.`);
      if (!by) throw new Error('WSL could not be installed again.');
      const ready = await waitUntil(
        () =>
          lines(file)
            .slice(from)
            .some((line) => /Local runtime prepared\./.test(line)),
        { limit: 600_000, every: 1000 },
      );
      log(`  Windows at the end: ${JSON.stringify(view(events())).slice(0, 1500)}`);
      log(
        `  Startup log: ${JSON.stringify(
          lines(file)
            .slice(-30)
            .map((line) => line.slice(0, 200)),
        )}`,
      );
      await quit(close);
      const chat = [first, second].every(({ state: { window } }) => window);
      const once = Boolean(before.requestedAt) && before.requestedAt === after.requestedAt;
      const reason = [shown, again].every((windows) =>
        windows.some(({ text }) => /WSL/.test(text)),
      );
      return [
        chat && once && reason && ready ? 'named' : 'stuck',
        [
          chat ? 'the app page opened both times' : 'the app page did not open both times',
          before.requestedAt
            ? 'Nod asked for administrator approval by itself on the first start'
            : 'Nod did not ask on the first start',
          once ? 'and did not ask again' : `second start: ${JSON.stringify(after)}`,
          reason ? 'the reason was shown' : 'no reason about WSL was visible on the open page',
          ready
            ? 'ready by itself after WSL was installed'
            : 'not ready by itself in 10 min after WSL was installed',
        ].join('; '),
        [summary(first), summary(second)],
      ];
    },
  },
];
