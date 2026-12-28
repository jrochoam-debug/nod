import { execFile } from 'node:child_process';
import { appendFileSync, createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { engine, app, dataRoot } = config;
const emit = (kind, value = {}) =>
  appendFileSync(config.out, `${JSON.stringify({ at: Date.now(), kind, ...value })}\n`);
const load = (path) => import(pathToFileURL(join(engine, path)).href);
const text = (value, size) =>
  value === undefined || value === null || value === ''
    ? undefined
    : String(value).replace(/\s+/g, ' ').trim().slice(0, size);

emit('started', { pid: process.pid });
while (!existsSync(`${config.out}.go`)) await delay(50);

const failures = await load('desktop/runtime/failures.mjs').catch(() => undefined);
const { createDesktopLifecycle, computerNeedsReset } = await import(
  pathToFileURL(join(app, 'main/lifecycle.mjs')).href
);
const actions = {
  NOD_WSL_REQUIRED: 'install-wsl',
  NOD_COMPUTER_STORAGE_FULL: 'choose-folder',
  RUNTIME_ARCHIVE_REQUIRED: 'runtime-pack',
};

function describe(error) {
  const causes = [];
  const seen = new Set([error]);
  const walk = (value) => {
    for (const next of [value?.cause, ...(Array.isArray(value?.errors) ? value.errors : [])]) {
      if (!next || seen.has(next)) continue;
      seen.add(next);
      causes.push(text([next.code, next.message].filter(Boolean).join(' '), 300));
      walk(next);
    }
  };
  walk(error);
  return {
    code: error?.code,
    step: error?.step,
    exitCode: error?.exitCode,
    wslCode: error?.wslCode,
    name: error?.name,
    action: failures ? failures.ownerAction?.(error) : actions[error?.code],
    reason: failures?.failureReason?.(error),
    reset: computerNeedsReset?.(error) || undefined,
    message: text(error?.message ?? error, 700),
    causes: causes.length ? causes : undefined,
    details: text(error?.details, 1200),
  };
}

const network = () => {
  try {
    return JSON.parse(readFileSync(config.network, 'utf8'));
  } catch {
    return { mode: 'ok' };
  }
};
let requests = 0;

async function syntheticFetch(url, { signal, headers = {} } = {}) {
  const { mode, times = Infinity } = network();
  const fault = requests++ < times ? mode : 'ok';
  const size = statSync(config.pack).size;
  const from = Number(/^bytes=(\d+)-$/.exec(headers.range ?? '')?.[1] ?? 0);
  emit('request', { from, fault });
  if (fault === 'offline')
    throw Object.assign(new Error('net::ERR_INTERNET_DISCONNECTED'), {
      code: 'ERR_INTERNET_DISCONNECTED',
    });
  if (/^\d+$/.test(fault)) return new Response('', { status: Number(fault) });
  const source = createReadStream(config.pack, { start: from, signal });
  async function* body() {
    let sent = 0;
    for await (const chunk of source) {
      yield chunk;
      sent += chunk.length;
      if (fault === 'cut' && sent > (size - from) / 2)
        throw Object.assign(new Error('net::ERR_CONNECTION_RESET'), {
          code: 'ERR_CONNECTION_RESET',
        });
      if (fault === 'stall' && sent > (size - from) / 10)
        await new Promise((resolve, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
    }
  }
  return new Response(Readable.toWeb(Readable.from(body())), {
    status: from ? 206 : 200,
    headers: from ? { 'content-range': `bytes ${from}-${size - 1}/${size}` } : {},
  });
}

async function query(url, work) {
  const { default: pg } = await load('node_modules/pg/esm/index.mjs');
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 20_000 });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

let names;
const docker = (environment, args, timeout = 60_000) =>
  run(join(engine, 'windows-runtime/bin/docker.exe'), args, {
    env: { ...process.env, ...environment },
    timeout,
    windowsHide: true,
  }).then(({ stdout }) => stdout.trim());

const failed = (error) => text(`error ${error.code ?? ''} ${error.stderr || error.message}`, 300);

async function databaseMarker(url) {
  if (config.mark)
    await query(url, async (client) => {
      await client.query('CREATE TABLE IF NOT EXISTS probe_marker (value integer NOT NULL)');
      await client.query('DELETE FROM probe_marker');
      await client.query('INSERT INTO probe_marker VALUES (42)');
      if (config.owner)
        await client.query(
          `INSERT INTO account_settings(owner_id,onboarding_completed,bots_intro_seen,usage_data)
           VALUES ($1,true,true,false) ON CONFLICT (owner_id) DO UPDATE
           SET onboarding_completed=true,bots_intro_seen=true,usage_data=false`,
          [config.owner],
        );
    });
  return query(url, async (client) =>
    (await client.query('SELECT value FROM probe_marker')).rows[0]?.value === 42
      ? 'present'
      : 'missing',
  ).catch((error) => (error.code === '42P01' ? 'missing' : failed(error)));
}

async function workspaceMarker(environment) {
  const shell = (script) =>
    docker(environment, ['exec', '--user', 'node', names.workspace, 'sh', '-c', script]);
  if (config.mark) await shell('echo synthetic > /workspace/probe-marker && sync');
  return shell('cat /workspace/probe-marker 2>/dev/null || echo missing').then(
    (value) => (value === 'synthetic' ? 'present' : value),
    failed,
  );
}

const runtimeOptions = () => ({
  dataRoot,
  resourcesPath: engine,
  computerDirectory: config.computerDirectory,
  fetch: syntheticFetch,
  resolveDownloadUrl: async () => 'https://runtime.example.invalid/nod-Runtime-win32-x64.tar.gz',
});

const { openDatabase } = await load('desktop/runtime/database.mjs');
const runtimeModule = await load('desktop/runtime/index.mjs');
names = runtimeModule.computerNames(dataRoot);

const open = (options = {}) =>
  openDatabase({
    dataRoot,
    resourcesPath: engine,
    ...options,
    onEvent: ({ event, error }) => emit('database-event', { event, message: error?.message }),
  });

const prepare = (options) => runtimeModule.prepareRuntime({ ...runtimeOptions(), ...options });

async function direct() {
  let database;
  let runtime;
  let lastStatus = '';
  try {
    try {
      database = await open();
    } catch (error) {
      emit('error', { stage: 'database', ...describe(error) });
      return;
    }
    emit('database', { pendingMove: database.pendingMove });
    if (config.mode === 'database') {
      emit('ready', {
        markers: { database: await databaseMarker(database.url).catch(failed) },
        pendingMove: database.pendingMove,
      });
      return;
    }
    try {
      runtime = await prepare({
        database,
        onMoved: () => emit('moved'),
        onStatus: (value) => {
          const message = typeof value === 'string' ? value : value.message;
          if (message !== lastStatus)
            emit('status', { message: text(message, 400), stage: value?.stage });
          lastStatus = message;
        },
      });
    } catch (error) {
      emit('error', {
        stage: 'computer',
        ...describe(error),
        markers: { database: await databaseMarker(database.url).catch(failed) },
      });
      return;
    }
    emit('ready', {
      markers: {
        database: await databaseMarker(database.url).catch(failed),
        workspace: await workspaceMarker(runtime.environment).catch(failed),
      },
      pendingMove: database.pendingMove,
    });
    while (config.stay && !existsSync(`${config.out}.stop`)) await delay(100);
  } finally {
    await runtime?.close().catch((error) => emit('close-error', { message: error.message }));
    await database?.close().catch((error) => emit('close-error', { message: error.message }));
  }
}

async function handsOff() {
  let database;
  let lastStatus = '';
  let environment;
  const lifecycle = createDesktopLifecycle({
    openDatabase: async (options) => (database = await open(options)),
    prepareRuntime: prepare,
    stopRuntime: () => runtimeModule.stopRuntime({ dataRoot, resourcesPath: engine }),
    replaceComputer: () => runtimeModule.replaceComputer({ dataRoot }),
    validateStart: async () => {},
    startEngine: async () => emit('chat'),
    stopEngine: async () => {},
    onRuntimeStatus: ({ failure, details, ...value }) => {
      if (value.phase === 'error')
        emit('error', {
          stage: 'computer',
          ...describe(failure ?? new Error(value.message)),
          offers: Object.keys(value).filter((key) => key.startsWith('needs') && value[key]),
          shown: text(value.message, 400),
        });
      else if (value.message !== lastStatus)
        emit('status', { message: text(value.message, 400), stage: value.stage });
      lastStatus = value.message;
    },
    onRuntime: (value) => {
      if (value.environment) environment = value.environment;
    },
  });
  const start = (options) =>
    lifecycle.start(options).catch((error) => emit('start-error', describe(error)));
  void start();
  let clicked = false;
  while (!environment && !existsSync(`${config.out}.stop`)) {
    if (!clicked && existsSync(`${config.out}.click`)) {
      clicked = true;
      emit('click');
      void start({ retry: true });
    }
    await delay(100);
  }
  if (environment)
    emit('ready', {
      clicked,
      markers: {
        database: database && (await databaseMarker(database.url).catch(failed)),
        workspace: await workspaceMarker(environment).catch(failed),
      },
    });
  await lifecycle.close().catch((error) => emit('close-error', { message: error.message }));
}

try {
  if (config.mode === 'lifecycle') await handsOff();
  else await direct();
} catch (error) {
  emit('harness-error', { message: text(error.stack, 1500) });
}
emit('closed');
process.exit(0);
