import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { execute, log, report, root, sh } from './lib.mjs';

const bundles = process.env.PROBE_BUNDLES || '/opt/probe-bundles';
const wanted = process.env.PROBE_FAULTS.split(',')
  .map((name) => name.trim())
  .filter(Boolean);
const thread = '20000000-0000-4000-8000-000000000002';
const services = ['server', 'postgres', 'runtime', 'browser', 'workspace', 'workspace-network'];
const tail = (value, size = 500) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-size);
const wait = async (check, seconds, pause = 5000) => {
  const until = Date.now() + seconds * 1000;
  let value;
  do {
    value = await check();
    if (value.ok) return value;
    await delay(pause);
  } while (Date.now() < until);
  return value;
};

class Stack {
  constructor(name, { prefix = [], docker = {} } = {}) {
    this.directory = `/opt/probe-install/${name}`;
    this.prefix = prefix;
    this.dockerEnvironment = docker;
  }
  shell(script, { timeout = 600_000, input } = {}) {
    const [command, ...args] = [
      ...this.prefix,
      'bash',
      '-c',
      `cd ${this.directory} 2>/dev/null; ${script}`,
    ];
    const child = execute(command, args, {
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...this.dockerEnvironment },
    });
    child.child.stdin.on('error', () => {});
    child.child.stdin.end(input);
    return child.then(({ stdout }) => stdout.trim());
  }
  unpack(version) {
    const script = `mkdir -p ${this.directory}; cp -a ${bundles}/${version}/. ${this.directory}/`;
    return this.prefix.length ? this.shell(script) : sh(script);
  }
  async install() {
    const started = Date.now();
    const result = await this.shell('sh install.sh', { timeout: 900_000 }).then(
      (output) => ({ ok: true, output: tail(output, 300) }),
      (error) => ({
        ok: false,
        exitCode: error.code,
        output: tail(`${error.stdout} ${error.stderr}`, 900),
      }),
    );
    this.environment = Object.fromEntries(
      (await this.shell('cat .env').catch(() => ''))
        .split('\n')
        .filter((line) => /^[A-Z_]+=/.test(line))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    this.project = this.environment.COMPOSE_PROJECT_NAME;
    this.port = this.environment.PORT || '4310';
    return { ...result, seconds: Math.round((Date.now() - started) / 1000) };
  }
  compose(args, options) {
    return this.shell(`docker compose --file compose.yaml --env-file .env ${args}`, options);
  }
  async api(path, options = {}) {
    const headers = `-H 'Authorization: Bearer ${this.environment.NOD_AUTH_TOKEN}' -H 'Content-Type: application/json'`;
    const body = options.body ? `-X POST --data '${JSON.stringify(options.body)}'` : '';
    const output = await this.shell(
      `curl -s -m 10 -w '\\n%{http_code}' ${headers} ${body} http://127.0.0.1:${this.port}${path} -H 'Host: localhost:${this.port}'`,
    );
    const at = output.lastIndexOf('\n');
    return { status: Number(output.slice(at + 1)), body: output.slice(0, at) };
  }
  async inside(script, timeout = 200_000) {
    const output = await this.shell(
      `docker exec -i ${this.project}-server-1 node --import tsx --input-type=module`,
      { input: script, timeout },
    );
    return JSON.parse(output.split('\n').findLast((line) => line.startsWith('{')));
  }
  async mark() {
    const owner = JSON.parse((await this.api('/api/session')).body).user.id;
    return this.inside(`
      import { mkdir, writeFile } from 'node:fs/promises';
      import { createBots } from './src/server/bots.ts';
      import { transaction } from './src/server/transaction.ts';
      import { createDockerWorkspace } from './src/providers/docker/index.ts';
      import { pool } from './src/server/db.ts';
      const root = process.env.NOD_DATA_ROOT;
      const path = root + '/workspaces/${thread}';
      await mkdir(path, { recursive: true });
      const workspace = createDockerWorkspace({ container: process.env.WORKSPACE_CONTAINER, workspaceRoot: root + '/workspaces' });
      const result = await workspace.open({ threadId: '${thread}', workspacePath: path, signal: AbortSignal.timeout(60000) }).exec('printf synthetic > marker', {});
      await pool.query("CREATE TABLE IF NOT EXISTS probe_marker (value text)");
      await pool.query("INSERT INTO probe_marker VALUES ('synthetic')");
      await writeFile(root + '/probe-marker', 'synthetic');
      const bots = createBots({ pool, ownerId: '${owner}', nodModel: () => ({ provider: 'openai', model: 'synthetic' }) });
      result.bot = await transaction((client) => bots.create(client, { name: 'Synthetic' }), pool);
      console.log(JSON.stringify(result));
      process.exit(0);`);
  }
  async probe({ page = true } = {}) {
    const result = {};
    result.api = await this.api('/api/session').then(
      ({ status }) => status === 200 || status,
      (error) => tail(error.message, 120),
    );
    const inside = await this.inside(
      `
      import { readFile } from 'node:fs/promises';
      import { createDockerWorkspace } from './src/providers/docker/index.ts';
      import { createContainerBrowserComputer } from './src/providers/container-browser/index.ts';
      import { pool } from './src/server/db.ts';
      const root = process.env.NOD_DATA_ROOT;
      const path = root + '/workspaces/${thread}';
      const reason = (error) => [error.code, error.message, error.details].filter(Boolean).join(' ').replace(/\\s+/g, ' ').slice(0, 400);
      const limited = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('no answer in ' + ms / 1000 + ' s')), ms))]);
      const workspace = createDockerWorkspace({ container: process.env.WORKSPACE_CONTAINER, workspaceRoot: root + '/workspaces' });
      const run = async (script, bot) => {
        const chunks = [];
        const { exitCode } = await limited(workspace.open({ threadId: '${thread}', workspacePath: path, signal: AbortSignal.timeout(50000), ...(bot ? { bot } : {}) }).exec(script, { onData: (chunk) => chunks.push(chunk) }), 45000);
        return exitCode === 0 ? Buffer.concat(chunks).toString().trim() : 'exit ' + exitCode + ' ' + Buffer.concat(chunks);
      };
      const result = {};
      result.db = await limited(pool.query('SELECT value FROM probe_marker'), 15000).then(({ rows }) => rows[0]?.value === 'synthetic', reason);
      result.serverFile = await readFile(root + '/probe-marker', 'utf8').then((value) => value === 'synthetic', reason);
      result.workspace = await run('cat marker').then((value) => value === 'synthetic' || value, reason);
      result.network = await run('curl -s -o /dev/null -m 15 -w %{http_code} https://example.com').then((value) => value === '200' || value, reason);
      const bots = await limited(pool.query('SELECT id, uid FROM bots WHERE archived_at IS NULL ORDER BY created_at LIMIT 1'), 15000).then(({ rows }) => rows, () => []);
      result.botUser = bots[0]?.uid;
      result.bot = bots[0] ? await run('echo bot works', { id: bots[0].id, uid: bots[0].uid }).then((value) => value === 'bot works' || value, reason) : 'no bot';
      if (${page}) {
        const browser = createContainerBrowserComputer({ container: process.env.BROWSER_CONTAINER, dataRoot: root });
        result.page = await limited(browser.act('${thread}', { action: 'open', url: 'https://example.com/' }), 60000).then((page) => new URL(page.url).hostname === 'example.com', reason);
      }
      console.log(JSON.stringify(result));
      process.exit(0);`,
    ).catch((error) => ({ inside: tail(error.stderr || error.message, 300) }));
    Object.assign(result, inside);
    const checks = [
      'api',
      'db',
      'serverFile',
      'workspace',
      'network',
      'bot',
      ...(page ? ['page'] : []),
    ];
    result.ok = checks.every((name) => result[name] === true);
    return result;
  }
  async states() {
    const output = await this.shell(
      `docker ps -a --filter label=com.docker.compose.project=${this.project} --format '{{.Label "com.docker.compose.service"}}={{.Status}}'`,
    ).catch((error) => tail(error.stderr));
    return output.split('\n').sort().join('; ');
  }
  logs(service, lines = 12) {
    return this.compose(`logs --no-color --no-log-prefix --tail ${lines} ${service}`).then(
      (value) => tail(value, 700),
      (error) => tail(error.stderr),
    );
  }
}

const daemon = async (config) => {
  await root(`mkdir -p /etc/docker; cat > /etc/docker/daemon.json <<'JSON'
${JSON.stringify(config)}
JSON
systemctl reset-failed docker || true; systemctl restart docker`);
};
const lost = (result) =>
  ['db', 'serverFile'].some((name) => result[name] === false) || result.workspace === '';
const version = () => sh(`docker version --format '{{.Server.Version}}'`);
const ready = async (name, options, bundle = 'subject') => {
  const stack = new Stack(name, options);
  await stack.unpack(bundle);
  const installed = await stack.install();
  if (!installed.ok) return { stack, installed };
  const marked = await stack
    .mark()
    .catch((error) => ({ error: tail(error.stderr || error.message) }));
  const before = await stack.probe();
  log({ installed, marked, before });
  return { stack, installed, marked, before };
};
const recovered = async (stack, seconds) => {
  const started = Date.now();
  const after = await wait(() => stack.probe({ page: false }), seconds);
  const full = after.ok ? await stack.probe() : after;
  return {
    ...full,
    seconds: Math.round((Date.now() - started) / 1000),
    states: await stack.states(),
  };
};

const update = (from) => async () => {
  const { stack, installed, before } = await ready(`update-${from}`, {}, from);
  if (!installed.ok) throw new Error(`The ${from} bundle did not install: ${installed.output}`);
  const proxy = () =>
    sh(`docker inspect --format '{{.Id}} {{.State.StartedAt}}' ${stack.project}-runtime-1`);
  const old = await proxy();
  await stack.unpack('subject');
  const updated = await stack.install();
  const after = await stack.probe();
  const same = old === (await proxy());
  let workaround;
  if (!after.ok) {
    await stack.compose('restart runtime');
    workaround = await wait(() => stack.probe({ page: false }), 60);
  }
  return {
    result: lost(after) ? 'data-lost' : after.ok ? 'repaired' : 'stuck',
    before,
    updated,
    proxyKeptRunning: same,
    after,
    afterRestartingTheProxyByHand: workaround,
  };
};

const mapped = async () => {
  await daemon({ 'userns-remap': 'default' });
  const { stack, installed, before } = await ready('userns');
  const first = {
    installed,
    before,
    runtime: await stack.logs('runtime'),
    states: await stack.states(),
  };
  let relaxed;
  if (installed.ok && !before.ok) {
    await root('chmod 666 /var/run/docker.sock');
    await stack.compose('restart runtime');
    const marked = await stack
      .mark()
      .catch((error) => ({ error: tail(error.stderr || error.message) }));
    relaxed = { marked, ...(await stack.probe()) };
  }
  return { result: before?.ok ? 'repaired' : 'stuck', ...first, withAnOpenSocket: relaxed };
};

const container = (size) => async () => {
  await root(
    `
snap list lxd >/dev/null 2>&1 || snap install lxd
lxd init --auto
iptables -P FORWARD ACCEPT
lxc launch ubuntu:24.04 probe -c security.nesting=true -c security.syscalls.intercept.mknod=true -c security.syscalls.intercept.setxattr=true${size ? ` -c security.idmap.isolated=true -c security.idmap.size=${size}` : ''}
for i in $(seq 60); do lxc exec probe -- getent hosts download.docker.com >/dev/null && break; sleep 2; done
lxc exec probe -- sh -c 'curl -fsSL https://get.docker.com | sh' >/dev/null 2>&1
lxc exec probe -- mkdir -p ${bundles}
lxc config device add probe bundles disk source=${bundles}/subject path=${bundles}/subject readonly=true shift=true || lxc config device add probe bundles disk source=${bundles}/subject path=${bundles}/subject readonly=true`,
    { timeout: 900_000 },
  );
  const map = await root(`lxc exec probe -- cat /proc/self/uid_map`);
  const { stack, installed, before } = await ready('container', {
    prefix: ['sudo', 'lxc', 'exec', 'probe', '--'],
  });
  return {
    result: before?.ok ? 'repaired' : 'stuck',
    userMap: tail(map),
    docker: await stack
      .shell(`docker version --format '{{.Server.Version}}'`)
      .catch((error) => tail(error.stderr)),
    installed,
    before,
    states: await stack.states(),
  };
};

const rootless = async () => {
  await root(`curl -fsSL https://download.docker.com/linux/ubuntu/gpg > /etc/apt/keyrings/probe-docker.asc
echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/probe-docker.asc] https://download.docker.com/linux/ubuntu noble stable' > /etc/apt/sources.list.d/probe-docker.list
apt-get update -qq
apt-get install -y -qq uidmap docker-ce-rootless-extras slirp4netns dbus-user-session >/dev/null
systemctl stop docker.socket docker; rm -f /var/run/docker.sock
sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 >/dev/null
loginctl enable-linger ${process.env.USER}`);
  const runtime = `/run/user/${process.getuid()}`;
  const environment = {
    XDG_RUNTIME_DIR: runtime,
    DOCKER_HOST: `unix://${runtime}/docker.sock`,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
  };
  await sh('dockerd-rootless-setuptool.sh install --skip-iptables 2>&1 | tail -5', {
    env: { ...process.env, ...environment },
  });
  const { stack, installed, before } = await ready('rootless', { docker: environment });
  const first = {
    installed,
    before,
    runtime: await stack.logs('runtime'),
    states: await stack.states(),
  };
  let moved;
  if (installed.ok && !before.ok) {
    await stack.shell(`sed -i 's#- /var/run/docker.sock:#- ${runtime}/docker.sock:#' compose.yaml`);
    await stack.compose('up -d --no-build --wait --wait-timeout 120').catch(() => {});
    const marked = await stack
      .mark()
      .catch((error) => ({ error: tail(error.stderr || error.message) }));
    moved = { marked, ...(await stack.probe()) };
  }
  return {
    result: before?.ok ? 'repaired' : 'stuck',
    ...first,
    withTheUserSocketMounted: moved,
  };
};

const shared = {};
const healthy = async () => {
  if (!shared.stack) {
    Object.assign(shared, await ready('shared'));
    if (!shared.before?.ok)
      throw new Error(
        `The healthy stack is not healthy: ${JSON.stringify([shared.installed, shared.before])}`,
      );
  } else {
    await shared.stack
      .compose('up -d --no-build --wait --wait-timeout 180')
      .catch((error) => log({ repair: tail(error.stderr) }));
    const again = await wait(() => shared.stack.probe({ page: false }), 60);
    if (!again.ok) {
      await shared.stack
        .compose('up -d --no-build --force-recreate --wait --wait-timeout 180')
        .catch((error) => log({ repair: tail(error.stderr) }));
      const last = await wait(() => shared.stack.probe({ page: false }), 60);
      if (!last.ok) throw new Error(`The stack could not be restored: ${JSON.stringify(last)}`);
    }
  }
  return shared.stack;
};
const disturb =
  (action, seconds = 180) =>
  async () => {
    const stack = await healthy();
    await action(stack);
    await delay(5000);
    const after = await recovered(stack, seconds);
    let byHand;
    if (!after.ok) {
      await stack.compose('up -d --no-build --wait --wait-timeout 120').catch(() => {});
      byHand = await stack.probe({ page: false });
    }
    return {
      result: lost(after) ? 'data-lost' : after.ok ? 'repaired' : 'stuck',
      after,
      afterComposeUpByHand: byHand,
    };
  };
const crash = (service) => (stack) =>
  root(
    `kill -9 $(docker inspect --format '{{.State.Pid}}' ${stack.project}-${service}-1 2>/dev/null || docker inspect --format '{{.State.Pid}}' nod-${service}-${stack.project})`,
  );
const stop = (service) => (stack) => stack.compose(`kill ${service}`);

const password = async () => {
  const stack = await healthy();
  const saved = await stack.shell('cat .env');
  await stack.shell(
    `sed -i 's/^NOD_POSTGRES_PASSWORD=.*/NOD_POSTGRES_PASSWORD=${randomBytes(24).toString('hex')}/' .env`,
  );
  const installed = await stack.install();
  const after = await stack.probe();
  const server = await stack.logs('server');
  const states = await stack.states();
  if (!after.ok) {
    await stack.shell('cat > .env', { input: `${saved}\n` });
    await stack.install();
  }
  return {
    result: lost(after) ? 'data-lost' : after.ok ? 'repaired' : 'stuck',
    installed,
    after,
    states,
    server,
  };
};
const port = async () => {
  const stack = await healthy();
  await stack.compose('stop server');
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(Number(stack.port), '127.0.0.1', resolve));
  const installed = await stack.install();
  const named =
    installed.output.includes(stack.port) &&
    /in use|already allocated|address/i.test(installed.output);
  await new Promise((resolve) => blocker.close(resolve));
  const byItself = await wait(() => stack.probe({ page: false }), 60);
  const again = byItself.ok ? undefined : await stack.install();
  const after = await stack.probe();
  return {
    result: named && after.ok ? 'named' : 'stuck',
    installed,
    readyWithoutACommand: byItself.ok,
    again,
    after,
  };
};
const fullDisk = async () => {
  await root(`systemctl stop docker.socket docker containerd
truncate -s 14G /opt/probe-docker.img; mkfs.ext4 -q -F /opt/probe-docker.img; mkdir -p /mnt/probe-docker; mount -o loop /opt/probe-docker.img /mnt/probe-docker
systemctl start containerd`);
  await daemon({ 'data-root': '/mnt/probe-docker' });
  const { stack, installed, before } = await ready('full-disk');
  if (!before?.ok)
    throw new Error(
      `The stack on the small disk is not healthy: ${JSON.stringify([installed, before])}`,
    );
  await root(
    `fallocate -l $(df --output=avail -B1 /mnt/probe-docker | tail -1) /mnt/probe-docker/filler; dd if=/dev/zero of=/mnt/probe-docker/filler2 bs=64k status=none 2>/dev/null || true; df -h /mnt/probe-docker | tail -1`,
  );
  const whileFull = await stack.probe();
  await stack.compose('restart').catch(() => {});
  await delay(45_000);
  const restarted = await stack.probe({ page: false });
  const install = await stack.install();
  const logs = {
    server: await stack.logs('server'),
    postgres: await stack.logs('postgres'),
    states: await stack.states(),
  };
  await root('rm -f /mnt/probe-docker/filler /mnt/probe-docker/filler2');
  const after = await recovered(stack, 240);
  const named = /no space left/i.test(
    [
      JSON.stringify(whileFull),
      JSON.stringify(restarted),
      install.output,
      logs.server,
      logs.postgres,
    ].join(' '),
  );
  return {
    result: lost(after) ? 'data-lost' : after.ok && named ? 'named' : 'stuck',
    whileFull,
    restartedWhileFull: restarted,
    install,
    logs,
    readyAfterFreeingSpace: after.ok,
    after,
  };
};
const oldEngine = async () => {
  await root(`systemctl stop docker.socket docker containerd; systemctl mask docker.socket docker containerd
mkdir -p /opt/docker24; curl -fsSL https://download.docker.com/linux/static/stable/x86_64/docker-24.0.9.tgz | tar -xz --strip-components=1 -C /opt/docker24
PATH=/opt/docker24:$PATH nohup setsid /opt/docker24/dockerd --data-root /opt/docker24-data --group docker >/opt/docker24.log 2>&1 </dev/null &
for i in $(seq 40); do docker version >/dev/null 2>&1 && break; sleep 1; done`);
  const engine = await sh(
    `docker version --format '{{.Server.Version}} API {{.Server.APIVersion}}'`,
  );
  const { stack, installed, before } = await ready('docker24');
  let past;
  if (!installed.ok) {
    await stack.shell(`grep -q '^NOD_AUTH_TOKEN=.' .env || true`).catch(() => {});
    past = await stack
      .shell(
        `sed -i 's/-ge 44/-ge 43/' setup.sh && awk -v s="$(sha256sum setup.sh | cut -d' ' -f1)" '$2=="setup.sh"{print s"  setup.sh";next}{print}' checksums.sha256 > next && mv next checksums.sha256`,
      )
      .then(async () => {
        const again = await stack.install();
        if (again.ok) await stack.mark().catch(() => {});
        return { installed: again, probe: again.ok ? await stack.probe() : undefined };
      });
  }
  return {
    result: before?.ok
      ? 'repaired'
      : /Docker Engine \d+ or newer/.test(installed.output)
        ? 'named'
        : 'stuck',
    engine,
    installed,
    before,
    withTheVersionCheckRemoved: past,
  };
};

const faults = [
  {
    id: 'H9',
    row: 'H9',
    fault: 'none: clean install, bot, workspace, page',
    run: async () => {
      const { installed, before, marked } = await ready('clean');
      return { result: before?.ok ? 'repaired' : 'stuck', installed, marked, before };
    },
  },
  {
    id: 'P1-0.10.14',
    row: 'P1',
    fault: '0.10.14 with data and a bot, new install.sh without stopping',
    run: update('0.10.14'),
  },
  {
    id: 'P1-0.11.1',
    row: 'P1',
    fault: '0.11.1 with data and a bot, new install.sh without stopping',
    run: update('0.11.1'),
  },
  { id: 'P2-userns', row: 'P2', fault: 'Docker with userns-remap: bot command', run: mapped },
  {
    id: 'P2-container',
    row: 'P2',
    fault: 'Docker inside an unprivileged LXC container: bot command',
    run: container(),
  },
  {
    id: 'P2-container-64k',
    row: 'P2',
    fault: 'Docker inside an unprivileged LXC container with 65,536 user IDs: bot command',
    run: container(65_536),
  },
  { id: 'P2-rootless', row: 'P2', fault: 'rootless Docker: bot command', run: rootless },
  {
    id: 'P3-restart',
    row: 'P3',
    fault: 'systemctl restart docker',
    run: disturb(() => root('systemctl restart docker')),
  },
  {
    id: 'P3-daemon-killed',
    row: 'P3',
    fault: 'dockerd killed with SIGKILL',
    run: disturb(async (stack) => {
      const image = await sh(
        `docker inspect --format '{{.Config.Image}}' ${stack.project}-postgres-1`,
      );
      for (const policy of ['always', 'unless-stopped'])
        await sh(
          `docker rm -f probe-${policy} 2>/dev/null; docker run -d --init --name probe-${policy} --restart ${policy} --entrypoint sleep ${image} infinity`,
        );
      await root('pkill -KILL -x dockerd');
      await delay(20_000);
      log({
        otherContainers: await sh(
          `docker ps -a --filter name=probe- --format '{{.Names}}={{.Status}}'; journalctl -u docker --since '-1 min' --no-pager -o cat | grep -iE 'restor|kill|start' | tail -20`,
        ),
      });
    }),
  },
  {
    id: 'P3-stop-start',
    row: 'P3',
    fault: 'Docker and its containers stopped, then started as after a reboot',
    run: disturb(() =>
      root('systemctl stop docker.socket docker; sleep 5; systemctl start docker'),
    ),
  },
  ...services.map((service) => ({
    id: `P3-crash-${service}`,
    row: 'P3',
    fault: `${service} container process killed`,
    run: disturb(crash(service)),
  })),
  ...services.map((service) => ({
    id: `P3-kill-${service}`,
    row: 'P3',
    fault: `docker kill ${service}`,
    run: disturb(stop(service), 60),
  })),
  {
    id: 'P4-password',
    row: 'P4',
    fault: 'new NOD_POSTGRES_PASSWORD with existing volumes',
    run: password,
  },
  { id: 'P4-port', row: 'P4', fault: 'port occupied during install', run: port },
  { id: 'P4-disk', row: 'P4', fault: 'Docker disk full, then freed', run: fullDisk },
  { id: 'P4-docker24', row: 'P4', fault: 'Docker 24', run: oldEngine },
];

await root(`mkdir -p /opt/probe-install; chown ${process.getuid()} /opt/probe-install`);
const chosen = faults.filter((fault) =>
  wanted.some(
    (name) =>
      fault.id === name ||
      fault.row === name ||
      (name.endsWith('*') && fault.id.startsWith(name.slice(0, -1))),
  ),
);
if (!chosen.length) throw new Error(`Unknown faults: ${wanted.join(', ')}`);
for (const fault of chosen) {
  const started = Date.now();
  const engine = await version().catch(() => 'none');
  const base = {
    id: fault.id,
    row: fault.row,
    platform: `self-hosted, Docker ${engine}`,
    fault: fault.fault,
  };
  try {
    const value = await fault.run();
    report({ ...base, ...value, seconds: Math.round((Date.now() - started) / 1000) });
  } catch (error) {
    report({
      ...base,
      result: 'harness',
      seconds: Math.round((Date.now() - started) / 1000),
      error: tail(`${error.message} ${error.stderr ?? ''}`, 1500),
    });
  }
}
