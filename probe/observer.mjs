import { app, BrowserWindow, utilityProcess } from 'electron';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const folder = 'C:/probe/app';
const config = existsSync(`${folder}/config.json`)
  ? JSON.parse(readFileSync(`${folder}/config.json`, 'utf8'))
  : {};
const emit = (kind, value = {}) =>
  appendFileSync(
    `${folder}/events.jsonl`,
    `${JSON.stringify({ at: Date.now(), up: performance.now(), kind, ...value })}\n`,
  );
emit('main', { version: app.getVersion(), pid: process.pid });

const fork = utilityProcess.fork.bind(utilityProcess);
let engines = 0;
utilityProcess.fork = (file, args, options) => {
  const engine = options?.serviceName === 'Nod engine';
  if (engine) engines++;
  if (engine && config.reservePort && engines === 1) {
    const port = Number(options.env.PORT);
    const file = `${folder}/reserved-port.txt`;
    rmSync(file, { force: true });
    spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$s=New-Object Net.Sockets.Socket('InterNetwork','Stream','Tcp'); $out=New-Object byte[] 16; $null=$s.IOControl(-1744830364,[byte[]](${port >> 8},${port & 255},1,0),$out); try { $l=New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback,${port}); $l.Start(); $l.Stop(); $r='not blocked' } catch { $r=$_.Exception.InnerException.SocketErrorCode }; [IO.File]::WriteAllText('${file}',\"$r $([BitConverter]::ToString($out))\"); Start-Sleep -Seconds 1800`,
      ],
      { stdio: 'ignore', windowsHide: true },
    ).unref();
    const end = Date.now() + 40_000;
    while (!existsSync(file) && Date.now() < end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    emit('port-reserved', {
      port,
      bind: existsSync(file) ? readFileSync(file, 'utf8') : 'no answer',
    });
  }
  const child = fork(file, args, options);
  if (engine) {
    emit('engine-fork', { count: engines });
    child.on('exit', (code) => emit('engine-exit', { code }));
    if (config.exitOnce && engines === 1)
      child.once('spawn', () =>
        setTimeout(() => {
          emit('engine-killed', { killed: child.kill() });
        }, 3000),
      );
  }
  return child;
};

const loadURL = BrowserWindow.prototype.loadURL;
let slowed = false;
BrowserWindow.prototype.loadURL = function (url, options) {
  const engine = String(url).startsWith('http://127.0.0.1');
  if (!config.slowPage || !engine || slowed) return loadURL.call(this, url, options);
  slowed = true;
  emit('page-blocked');
  return new Promise((resolve) => setTimeout(resolve, 60_000)).then(() => {
    emit('page-released', { destroyed: this.isDestroyed() });
    if (!this.isDestroyed()) return loadURL.call(this, url, options);
  });
};
app.on('browser-window-created', (_event, window) => {
  const created = Date.now();
  emit('window-created', { id: window.id });
  window.on('closed', () => emit('window-closed', { id: window.id, ms: Date.now() - created }));
});

const within = (promise, ms) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('<no answer>'), ms))]);
const engineWindow = () =>
  BrowserWindow.getAllWindows().find(
    (window) => !window.isDestroyed() && window.webContents.getURL().startsWith('http://127.0.0.1'),
  );
let last = '';
let busy = false;
setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    const windows = [];
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue;
      const url = window.webContents.getURL();
      windows.push({
        id: window.id,
        visible: window.isVisible(),
        page: url.startsWith('http://127.0.0.1')
          ? `engine${new URL(url).pathname}`
          : url.split('?')[0],
        text: String(
          await within(
            window.webContents.executeJavaScript(
              "document.body ? document.body.innerText.replace(/\\s+/g, ' ').slice(0, 900) : ''",
            ),
            3000,
          ).catch((error) => error.message),
        ),
      });
    }
    const value = JSON.stringify(windows);
    if (value !== last) emit('windows', { windows });
    last = value;
    const command = `${folder}/command.json`;
    if (existsSync(command) && engineWindow()) {
      const { id, method, path, body } = JSON.parse(readFileSync(command, 'utf8'));
      rmSync(command);
      const reply = await within(
        engineWindow().webContents.executeJavaScript(
          `fetch(${JSON.stringify(path)}, ${JSON.stringify({
            method,
            ...(body && {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }),
          })}).then(async (response) => ({ status: response.status, text: (await response.text()).slice(0, 20000) }), (error) => ({ error: String(error) }))`,
        ),
        60_000,
      ).catch((error) => ({ error: error.message }));
      writeFileSync(`${folder}/reply-${id}.json`, JSON.stringify(reply));
    }
  } catch (error) {
    emit('observer-error', { message: error.message });
  } finally {
    busy = false;
  }
}, 1000);
