// 回归目标：一次插件加载只拥有自己的环回 shim。第二会话加载、并发加载、
// 乱序 shutdown 与接线失败都不得误杀或遗留别人的端口。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { after, beforeEach, test } from 'node:test';

import './trace-sandbox.mjs';

const plugin = (await import('../../index.js')).default;
const { QWENWORK_PROVIDER } = await import('../../lib/models.js');
const { startChatShim } = await import('../../lib/chat-shim.js');
const execFileAsync = promisify(execFile);

const SHIM_REGISTRY_KEY = '__piProviderQwenworkShims__';
const SHIM_PATH = fileURLToPath(new URL('../../lib/chat-shim.js', import.meta.url));

function fakePi({ failOn = null } = {}) {
  const providers = new Map();
  const handlers = new Map();
  const registered = [];
  return {
    providers,
    handlers,
    registered,
    registerProvider(id, cfg) {
      providers.set(id, cfg);
      registered.push(cfg);
    },
    on(name, fn) {
      if (name === failOn) throw new Error(`on failed: ${name}`);
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    async emit(name, ev) {
      for (const fn of handlers.get(name) ?? []) await fn(ev);
    },
  };
}

function portOf(baseUrl) {
  return Number(new URL(baseUrl).port);
}

function post(baseUrl, { agent, bearer = 'wrong-secret' } = {}) {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      target,
      {
        method: 'POST',
        agent,
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      },
      (res) => {
        const socket = res.socket;
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, socket, res }));
      },
    );
    req.on('error', reject);
    req.end('{"model":"qwen3.8-flash","messages":[{"role":"user","content":"probe"}]}');
  });
}

async function isServing(baseUrl, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const { status } = await post(baseUrl);
      return status === 401;
    } catch (error) {
      lastError = error;
      if (error?.code === 'ECONNREFUSED') return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw lastError ?? new Error(`timed out probing ${baseUrl}`);
}

async function isRefused(port, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    const result = await new Promise((resolve) => {
      const socket = net.connect(Number(port), '127.0.0.1');
      socket.setTimeout(500);
      socket.once('connect', () => {
        socket.destroy();
        resolve({ connected: true });
      });
      socket.once('error', (error) => resolve({ error }));
      socket.once('timeout', () => {
        socket.destroy();
        resolve({ error: Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' }) });
      });
    });
    if (result.connected) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    lastError = result.error;
    if (result.error?.code === 'ECONNREFUSED') return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw lastError ?? new Error(`port ${port} did not refuse connections within ${timeoutMs}ms`);
}

function baseUrlOf(pi) {
  return pi.providers.get(QWENWORK_PROVIDER).baseUrl;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const pis = [];
beforeEach(async () => {
  for (const pi of pis.splice(0)) {
    await pi.emit('session_shutdown', { type: 'session_shutdown' });
  }
});
after(async () => {
  for (const pi of pis.splice(0)) {
    await pi.emit('session_shutdown', { type: 'session_shutdown' });
  }
});

test('a second load in the same process does not kill the first shim', { timeout: 10000 }, async () => {
  const a = fakePi();
  const b = fakePi();
  pis.push(a, b);

  await plugin(a);
  const baseUrlA = baseUrlOf(a);
  assert.equal(await isServing(baseUrlA), true, 'first shim must be live before second load');

  await plugin(b);
  assert.equal(await isServing(baseUrlA), true, 'second load must not kill the first shim');
  assert.equal(await isServing(baseUrlOf(b)), true, 'second shim must be live');
  assert.notEqual(baseUrlA, baseUrlOf(b));
});

test('concurrent loads and same-owner reentry leave no orphan', { timeout: 15000 }, async () => {
  const a = fakePi();
  const b = fakePi();
  const c = fakePi();
  pis.push(a, b, c);

  await Promise.all([plugin(a), plugin(b)]);
  const baseUrlA = baseUrlOf(a);
  const baseUrlB = baseUrlOf(b);
  assert.notEqual(baseUrlA, baseUrlB);
  assert.equal(await isServing(baseUrlA), true);
  assert.equal(await isServing(baseUrlB), true);

  await a.emit('session_shutdown', { type: 'session_shutdown' });
  await b.emit('session_shutdown', { type: 'session_shutdown' });
  assert.equal(await isRefused(portOf(baseUrlA)), true);
  assert.equal(await isRefused(portOf(baseUrlB)), true);
  await tick();
  assert.equal(globalThis[SHIM_REGISTRY_KEY].live.size, 0);

  await Promise.all([plugin(c), plugin(c)]);
  const baseUrlC = baseUrlOf(c);
  assert.equal(await isServing(baseUrlC), true);
  await tick();
  assert.equal(globalThis[SHIM_REGISTRY_KEY].live.size, 1);
  assert.equal(c.registered.length, 2, 'same-owner reentry must create exactly two shims in sequence');
  assert.equal(await isRefused(portOf(c.registered[0].baseUrl)), true, 'the superseded shim must be closed');
  assert.equal(c.registered[1].baseUrl, baseUrlC);
});

test('out-of-order and repeated shutdown are idempotent', { timeout: 15000 }, async () => {
  const a = fakePi();
  const b = fakePi();
  pis.push(a, b);

  await plugin(a);
  await plugin(b);
  const baseUrlA = baseUrlOf(a);
  const baseUrlB = baseUrlOf(b);

  await b.emit('session_shutdown', { type: 'session_shutdown' });
  assert.equal(await isServing(baseUrlA), true);
  assert.equal(await isRefused(portOf(baseUrlB)), true);

  await a.emit('session_shutdown', { type: 'session_shutdown' });
  assert.equal(await isRefused(portOf(baseUrlA)), true);

  const shutdownAgain = Promise.all([
    a.emit('session_shutdown', { type: 'session_shutdown' }),
    b.emit('session_shutdown', { type: 'session_shutdown' }),
  ]);
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('shutdown hung')), 500));
  await Promise.race([shutdownAgain, timeout]);
});

test('same-session reload closes the old port and opens a new one', { timeout: 15000 }, async () => {
  const pi = fakePi();
  pis.push(pi);

  await plugin(pi);
  const oldBaseUrl = baseUrlOf(pi);
  await pi.emit('session_shutdown', { reason: 'reload' });
  await plugin(pi);
  const newBaseUrl = baseUrlOf(pi);

  assert.notEqual(portOf(oldBaseUrl), portOf(newBaseUrl));
  assert.equal(await isRefused(portOf(oldBaseUrl)), true);
  assert.equal(await isServing(newBaseUrl), true);
});

test('idle keep-alive sockets survive requests but do not block close()', { timeout: 15000 }, async () => {
  const shim = await startChatShim({ getCredential: async () => { throw new Error('unused'); } });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const first = await post(shim.baseUrl, { agent });
    assert.equal(first.status, 401);
    const socket = first.socket;
    assert.equal(socket.destroyed, false, 'socket must still be alive before close()');

    const second = await post(shim.baseUrl, { agent });
    assert.equal(second.status, 401);
    assert.equal(second.socket, socket, 'keep-alive must reuse the same socket');

    const startedAt = Date.now();
    await shim.close();
    assert.ok(Date.now() - startedAt < 1500, 'close() must not hang on an idle keep-alive socket');
    await tick();
    assert.equal(socket.destroyed, true);
  } finally {
    agent.destroy();
    await shim.close();
  }
});

test('the shim server does not keep a child process alive', { timeout: 10000 }, async () => {
  const script = `
    import { pathToFileURL } from 'node:url';
    const { startChatShim } = await import(${JSON.stringify(pathToFileURL(SHIM_PATH).href)});
    const shim = await startChatShim({ getCredential: async () => { throw new Error('unused'); } });
    console.log(shim.port);
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.dirname(SHIM_PATH),
    timeout: 5000,
  });
  assert.match(stdout.trim(), /^\d+$/);
});

test('wiring failure rolls back the record and closes the shim', { timeout: 10000 }, async () => {
  const pi = fakePi({ failOn: 'session_shutdown' });
  pis.push(pi);

  await assert.rejects(() => plugin(pi), /on failed: session_shutdown/);
  const registry = globalThis[SHIM_REGISTRY_KEY];
  assert.equal(registry.live.size, 0);
  assert.equal(registry.byOwner.has(pi), false);
  assert.equal(await isRefused(portOf(baseUrlOf(pi))), true);
});
