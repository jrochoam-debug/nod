import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const {
  PROBE_CODE: code,
  PROBE_DATA: dataRoot,
  PROBE_RESOURCES: resourcesPath = code,
  PROBE_MODE: mode = 'app',
  PROBE_NETWORK: network,
  PROBE_PACK: pack,
} = process.env;
const load = (path) => import(pathToFileURL(join(code, path)).href);
const started = Date.now();
const emit = (type, value = {}) =>
  process.stdout.write(`${JSON.stringify({ type, ms: Date.now() - started, ...value })}\n`);
const short = (value, size = 400) =>
  value === undefined ? undefined : String(value).replace(/\s+/g, ' ').trim().slice(-size);
const facts = (error) => ({
  code: error?.code,
  step: error?.step,
  exitCode: error?.exitCode,
  reason: error?.reason,
  message: short(error?.message),
  cause: short([error?.cause?.code, error?.cause?.message].filter(Boolean).join(' ')) || undefined,
  details: short(error?.details, 1500),
});

let database;
let environment;
let names;
let activeNetwork = network;
let failNetwork = Number(process.env.PROBE_NETWORK_FAILURES ?? Infinity);
const docker = (args, timeout = 60_000) =>
  run('docker', args, { env: { ...process.env, ...environment }, timeout });

async function syntheticFetch(url, { signal, headers = {} } = {}) {
  const size = (await stat(pack)).size;
  const from = Number(/^bytes=(\d+)-$/.exec(headers.range ?? '')?.[1] ?? 0);
  const network = activeNetwork;
  const failing = Boolean(network) && failNetwork > 0;
  if (failing) failNetwork--;
  emit('request', { from, fault: failing ? network : 'none' });
  if (failing && network === 'offline')
    throw Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND runtime.example.invalid'), {
        code: 'ENOTFOUND',
      }),
    });
  if (failing && /^\d+$/.test(network)) return new Response('', { status: Number(network) });
  const end = failing && network === 'cut' ? Math.floor(size / 2) : size;
  const source = createReadStream(pack, { start: from, end: Math.max(from, end) - 1, signal });
  async function* body() {
    for await (const chunk of source) {
      yield chunk;
      if (failing && network === 'stall')
        await new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
    }
    if (end < size) throw Object.assign(new TypeError('terminated'), { code: 'UND_ERR_SOCKET' });
  }
  return new Response(Readable.toWeb(Readable.from(body())), {
    status: from ? 206 : 200,
    headers: from ? { 'content-range': `bytes ${from}-${size - 1}/${size}` } : {},
  });
}

const { default: pg } = await import(
  pathToFileURL(join(code, 'node_modules/pg/esm/index.mjs')).href
).catch(() => import(pathToFileURL(join(code, 'node_modules/pg/lib/index.js')).href));
async function query(text, url = database?.url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    return (await client.query(text)).rows;
  } finally {
    await client.end().catch(() => {});
  }
}

const locations = () => ({
  workspace: [names.workspace, '/workspace/probe-marker'],
  tools: [names.workspace, '/home/node/probe-marker'],
  browser: [names.browser, '/data/probe-marker'],
});
async function mark(value, url) {
  await query(
    `CREATE TABLE IF NOT EXISTS probe_marker(value text); INSERT INTO probe_marker VALUES ('${value}')`,
    url,
  );
  if (environment)
    for (const [container, path] of Object.values(locations()))
      await docker([
        'exec',
        '--user',
        'node',
        container,
        'sh',
        '-c',
        `printf %s '${value}' > ${path} && sync`,
      ]);
}
async function check(value) {
  const markers = {};
  markers.db = await query('SELECT value FROM probe_marker').then(
    (rows) => rows.some((row) => row.value === value),
    (error) => (error.code === '42P01' ? false : `error ${error.code}`),
  );
  if (environment)
    for (const [name, [container, path]] of Object.entries(locations()))
      markers[name] = await docker(['exec', container, 'cat', path]).then(
        ({ stdout }) => stdout.trim() === value,
        (error) =>
          /No such file/.test(error.stderr) ? false : `error ${short(error.stderr, 160)}`,
      );
  return markers;
}

const commands = {
  mark: ({ value }) => mark(value),
  check: ({ value }) => check(value),
  async page() {
    Object.assign(process.env, environment);
    const { createContainerBrowserComputer } = await load(
      'src/providers/container-browser/index.ts',
    );
    const browser = createContainerBrowserComputer({ dataRoot, container: names.browser });
    try {
      const page = await browser.act(
        'synthetic-probe',
        { action: 'open', url: 'https://example.com' },
        AbortSignal.timeout(90_000),
      );
      return new URL(page.url).hostname === 'example.com';
    } finally {
      await browser.dispose();
    }
  },
  async exec({ script, timeout = 600_000 }) {
    Object.assign(process.env, environment);
    const { createDockerWorkspace } = await load('src/providers/docker/index.ts');
    const root = join(dataRoot, 'workspaces');
    const provider = createDockerWorkspace({ container: names.workspace, workspaceRoot: root });
    const id = '10000000-0000-4000-8000-000000000001';
    const output = [];
    try {
      const session = provider.open({
        threadId: id,
        workspacePath: join(root, id),
        signal: AbortSignal.timeout(timeout),
      });
      const { exitCode } = await session.exec(script, { onData: (chunk) => output.push(chunk) });
      return { exitCode, output: short(Buffer.concat(output).toString()) };
    } catch (error) {
      return { ...facts(error), uncertain: error.uncertain, output: short(Buffer.concat(output)) };
    } finally {
      void provider.dispose();
    }
  },
  network: ({ fault }) => {
    activeNetwork = fault;
  },
  docker: async ({ args }) => (await docker(args)).stdout.trim(),
};

if (mode === 'legacy') {
  const { prepareRuntime, computerNames } = await load('desktop/runtime/index.mjs');
  let hosted;
  try {
    const { openDatabase } = await load('desktop/runtime/database.mjs');
    hosted = await openDatabase({ dataRoot, resourcesPath });
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
  const runtime = await prepareRuntime({
    dataRoot,
    resourcesPath,
    database: hosted,
    preserveRuntimeCache: true,
    onStatus: (value) =>
      emit('status', { phase: value.phase, stage: value.stage, message: value.message }),
  });
  environment = runtime.environment;
  names = computerNames
    ? computerNames(dataRoot)
    : { workspace: environment.WORKSPACE_CONTAINER, browser: environment.BROWSER_CONTAINER };
  database = { url: hosted?.url ?? environment.DATABASE_URL };
  commands.close = async () => {
    await runtime.close();
    await hosted?.close();
  };
  emit('ready');
} else {
  const [{ createDesktopLifecycle }, databases, runtimes] = await Promise.all([
    load('desktop/main/lifecycle.mjs'),
    load('desktop/runtime/database.mjs'),
    load('desktop/runtime/index.mjs'),
  ]);
  names = runtimes.computerNames(dataRoot);
  const { failureReason, ownerAction } = await load('desktop/runtime/failures.mjs').catch(
    (error) => {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      return {};
    },
  );
  const failing = (type) => (error) => {
    emit(type, facts(error));
    throw error;
  };
  const lifecycle = createDesktopLifecycle({
    failureReason,
    ownerAction,
    openDatabase: async ({ signal }) => {
      emit('database-attempt');
      const opening = databases.openDatabase({
        dataRoot,
        resourcesPath,
        signal,
        onEvent: ({ event, error, details }) =>
          emit('database-event', {
            event,
            ...(error ? facts(error) : {}),
            details: short(details),
          }),
      });
      database = await opening.catch(failing('database-failed'));
      emit('database', { pendingMove: database.pendingMove });
      return database;
    },
    prepareRuntime: async (options) => {
      if (mode === 'database') return { environment: undefined, close: async () => {} };
      emit('attempt');
      const preparing = runtimes.prepareRuntime({
        ...options,
        dataRoot,
        resourcesPath,
        preserveRuntimeCache: true,
        ...(pack
          ? {
              fetch: syntheticFetch,
              resolveDownloadUrl: async () => 'https://runtime.example.invalid/pack.tar.gz',
            }
          : {}),
      });
      return preparing.catch(failing('attempt-failed'));
    },
    stopRuntime: () => runtimes.stopRuntime({ dataRoot, resourcesPath }),
    replaceComputer: () => runtimes.replaceComputer({ dataRoot }),
    validateStart: async () => {},
    startEngine: async () => emit('chat'),
    stopEngine: async () => {},
    onRuntimeStatus: (value) =>
      emit(value.phase === 'error' ? 'error' : 'status', {
        phase: value.phase,
        stage: value.stage,
        message: short(value.message),
        progress: value.progress,
        offers: ['needsRuntimeArchive', 'needsWsl', 'needsStorage', 'needsComputerReset'].filter(
          (name) => value[name],
        ),
        ...(value.failure ? facts(value.failure) : {}),
        ...(value.reason ? { reason: value.reason } : {}),
      }),
    onRuntime: (value) => {
      environment = value.environment;
      if (!value.error && 'environment' in value) emit('ready');
    },
  });
  commands.retry = () => void lifecycle.warmup({ retry: true }).catch(() => {});
  commands.lost = ({ reason }) => {
    if (!lifecycle.computerLost) return 'unsupported';
    void Promise.resolve(lifecycle.computerLost(reason)).catch(() => {});
    return 'reported';
  };
  commands.reset = async () => {
    await lifecycle.replaceComputer();
    commands.retry();
  };
  commands.close = () => lifecycle.close();
  lifecycle.allowEngine();
  lifecycle.warmup().catch(() => {});
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, command, ...input } = JSON.parse(line);
  void Promise.resolve()
    .then(() => commands[command](input))
    .then(
      (value) => emit('answer', { id, value }),
      (error) => emit('answer', { id, error: facts(error) }),
    )
    .then(() => command === 'close' && process.exit(0));
}
