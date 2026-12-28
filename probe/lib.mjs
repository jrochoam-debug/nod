import { execFile, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const output = process.env.PROBE_OUTPUT || join(here, 'output');
mkdirSync(output, { recursive: true });
export const execute = promisify(execFile);
export const sh = async (script, options = {}) => {
  const { stdout } = await execute('bash', ['-euo', 'pipefail', '-c', script], {
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  return stdout.trim();
};
export const root = async (script, options) => {
  const child = execute('sudo', ['bash', '-euo', 'pipefail', '-s'], {
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  child.child.stdin.end(`main() {\n${script}\n}\nmain </dev/null\n`);
  return (await child).stdout.trim();
};
export const log = (value) => {
  const line = JSON.stringify({ time: new Date().toISOString().slice(11, 19), ...value });
  console.log(line);
  appendFileSync(join(output, 'log.jsonl'), `${line}\n`);
};
export const report = (value) => {
  appendFileSync(join(output, 'results.jsonl'), `${JSON.stringify(value)}\n`);
  log({ RESULT: value.id, ...value });
};
export const limited = (promise, ms, what) => {
  const timer = new AbortController();
  return Promise.race([
    promise.finally(() => timer.abort()),
    delay(ms, undefined, { signal: timer.signal }).then(
      () => {
        throw Object.assign(new Error(`${what} passed ${ms / 1000} s`), { code: 'PROBE_LIMIT' });
      },
      () => new Promise(() => {}),
    ),
  ]);
};

export class App {
  constructor({ label, env = {}, code = process.env.PROBE_SUBJECT_DIR, wrap = [] }) {
    this.label = label;
    this.events = [];
    this.answers = new Map();
    this.next = 0;
    this.watchers = new Set();
    const command = [...wrap, process.execPath, '--import', 'tsx', join(here, 'session.mjs')];
    this.child = spawn(command[0], command.slice(1), {
      cwd: code,
      env: { ...process.env, ...env, PROBE_CODE: code },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdin.on('error', () => {});
    this.stderr = '';
    this.child.stderr.on('data', (chunk) => (this.stderr = (this.stderr + chunk).slice(-3000)));
    this.exited = new Promise((resolve) => this.child.once('close', resolve)).then((exit) => {
      this.push({ type: 'exit', exit, stderr: this.stderr.slice(-800) || undefined });
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        event = { type: 'output', line: line.slice(0, 400) };
      }
      this.push(event);
    });
  }

  push(event) {
    if (event.type === 'answer') {
      this.answers.get(event.id)?.(event);
      return;
    }
    const last = this.events.at(-1);
    this.events.push(event);
    if (!(event.progress !== undefined && last?.message === event.message))
      log({ app: this.label, ...event });
    for (const watcher of [...this.watchers]) watcher(event);
  }

  send(command, input = {}, limit = 180_000) {
    const id = ++this.next;
    const answer = new Promise((resolve) => this.answers.set(id, resolve));
    this.child.stdin.write(`${JSON.stringify({ id, command, ...input })}\n`);
    return limited(
      Promise.race([
        answer,
        this.exited.then(() => ({ error: { message: 'The session process ended.' } })),
      ]),
      limit,
      command,
    ).then(({ value, error }) => {
      if (error) throw Object.assign(new Error(error.message), error);
      return value;
    });
  }

  until(accept, from, limit) {
    const found = this.events.slice(from).find(accept);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => {
      const finish = (event) => {
        clearTimeout(timer);
        this.watchers.delete(watcher);
        resolve(event);
      };
      const watcher = (event) => accept(event) && finish(event);
      const timer = setTimeout(() => finish({ type: 'limit', seconds: limit / 1000 }), limit);
      this.watchers.add(watcher);
    });
  }

  outcome(from = 0, limit = 600_000) {
    return this.until((event) => ['ready', 'error', 'exit'].includes(event.type), from, limit);
  }

  tries(from) {
    const tries = this.events
      .slice(from)
      .filter((event) => ['attempt', 'database-attempt'].includes(event.type)).length;
    return tries ? { tries } : {};
  }

  async selfRecovery(from, { quiet = 75_000, limit = 600_000 } = {}) {
    const until = Date.now() + limit;
    const failed = ['error', 'attempt-failed', 'database-failed'];
    const over = ['ready', 'exit'];
    const known = [...failed, ...over, 'attempt', 'database-attempt', 'status'];
    let seen = from;
    while (Date.now() < until) {
      const event = await this.until(
        (item) => known.includes(item.type),
        seen,
        Math.min(quiet, until - Date.now()),
      );
      if (event.type === 'limit') return undefined;
      if (over.includes(event.type)) return event;
      seen = this.events.indexOf(event) + 1;
      if (failed.includes(event.type)) continue;
      const settled = await this.until(
        (item) => [...failed, ...over].includes(item.type),
        seen,
        until - Date.now(),
      );
      if (!failed.includes(settled.type)) return settled;
      seen = this.events.indexOf(settled) + 1;
    }
  }

  close(limit = 200_000) {
    if (this.child.exitCode !== null || this.child.signalCode) return Promise.resolve();
    return this.send('close', {}, limit).catch((error) => {
      log({ app: this.label, close: error.message, code: error.code });
      this.child.kill('SIGKILL');
    });
  }
}

export const same = (markers) => Object.values(markers).every((value) => value === true);
export const pick = (event) =>
  Object.fromEntries(
    ['type', 'code', 'step', 'exitCode', 'reason', 'message', 'offers']
      .filter((name) => event?.[name] !== undefined && event[name]?.length !== 0)
      .map((name) => [name, event[name]]),
  );
export const subject = async () => (await readFile(join(here, 'subject'), 'utf8')).trim();
