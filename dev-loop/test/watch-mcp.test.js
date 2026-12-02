import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { RefusedCall } from '../lib/watch/allowlist.js';
import { GatewayError, McpClient } from '../lib/watch/mcp.js';
import { KEY, fakePr, startGateway } from './fake-gateway.js';

const ARGS = { method: 'get', owner: 'o', repo: 'r', pullNumber: 1 };

async function setup(options = {}) {
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() }, ...options });
  const sleeps = [];
  const client = new McpClient({
    url: gateway.url,
    auth: { name: 'authorization', value: `Bearer ${KEY}` },
    sleep: async (ms) => sleeps.push(ms),
    secrets: [KEY],
  });
  return { gateway, client, sleeps };
}

test('handshake: initialize, notifications/initialized, then tools/call, on one session reused for every call', async () => {
  const { gateway, client } = await setup();
  try {
    await client.callTool('pull_request_read', ARGS);
    await client.callTool('pull_request_read', { ...ARGS, method: 'get_reviews', page: 1, perPage: 100 });
    await client.callTool('pull_request_read', ARGS);
    assert.deepEqual(gateway.log.rpc, ['initialize', 'notifications/initialized', 'tools/call', 'tools/call', 'tools/call']);
    assert.equal(gateway.log.sessions, 1);
    await client.close();
    assert.equal(gateway.log.deletes, 1);
  } finally {
    await gateway.stop();
  }
});

test('replies sent as an event stream are read too', async () => {
  const { gateway, client } = await setup({ sse: true });
  try {
    assert.equal((await client.callTool('pull_request_read', ARGS)).state, 'open');
  } finally {
    await gateway.stop();
  }
});

test('HTTP 503 is retried with growing backoff, then succeeds', async () => {
  const { gateway, client, sleeps } = await setup({ busy: 3 });
  try {
    assert.equal((await client.callTool('pull_request_read', ARGS)).state, 'open');
    assert.deepEqual(sleeps, [1000, 2000, 4000]);
  } finally {
    await gateway.stop();
  }
});

test('"too many MCP sessions" on initialize is retried', async () => {
  const { gateway, client, sleeps } = await setup({ tooManySessions: 2 });
  try {
    assert.equal((await client.callTool('pull_request_read', ARGS)).state, 'open');
    assert.deepEqual(sleeps, [1000, 2000]);
    assert.equal(gateway.log.sessions, 1);
  } finally {
    await gateway.stop();
  }
});

test('it gives up after the retries are used and says the gateway is busy', async () => {
  const { gateway, client, sleeps } = await setup({ busy: 99 });
  try {
    await assert.rejects(client.callTool('pull_request_read', ARGS), (err) => err instanceof GatewayError && /busy \(HTTP 503\)/.test(err.message));
    assert.equal(sleeps.length, 4);
  } finally {
    await gateway.stop();
  }
});

test('a dropped session (HTTP 404) is replaced once and the call retried', async () => {
  const { gateway, client } = await setup();
  try {
    await client.callTool('pull_request_read', ARGS);
    gateway.state.dropSession = true;
    assert.equal((await client.callTool('pull_request_read', ARGS)).state, 'open');
    assert.equal(gateway.log.sessions, 2);
  } finally {
    await gateway.stop();
  }
});

test('only pull_request_read and its five read methods go out: anything else is refused before any request', async () => {
  const { gateway, client } = await setup();
  try {
    const tools = ['merge_pull_request', 'pull_request_review_write', 'list_secrets', 'get_and_enable', 'read_and_publish', 'pull_request_read ', 'PULL_REQUEST_READ', ''];
    for (const tool of tools) await assert.rejects(client.callTool(tool, ARGS), RefusedCall, tool);
    const methods = ['merge', 'create', 'get_and_merge', 'get_pull_request', 'list_reviews', 'GET', 'get ', '', undefined, null, 5];
    for (const method of methods) await assert.rejects(client.callTool('pull_request_read', { ...ARGS, method }), RefusedCall, String(method));
    await assert.rejects(client.callTool('pull_request_read', undefined), RefusedCall);
    await assert.rejects(client.callTool('pull_request_review_write', { ...ARGS, method: 'create' }), /not pull_request_read/);
    await assert.rejects(client.callTool('pull_request_read', { ...ARGS, method: 'merge' }), /not one of the five read methods/);
    assert.equal(gateway.log.posts, 0, 'not even a handshake');
    for (const method of ['get', 'get_reviews', 'get_comments', 'get_review_comments', 'get_check_runs']) await client.callTool('pull_request_read', { ...ARGS, method });
    assert.equal(gateway.log.calls.length, 5);
  } finally {
    await gateway.stop();
  }
});

test('HTTP 429, 502 and 504 are retried like 503, and Retry-After is honoured but capped', async () => {
  for (const busyStatus of [429, 502, 503, 504]) {
    const { gateway, client, sleeps } = await setup({ busy: 2, busyStatus });
    try {
      assert.equal((await client.callTool('pull_request_read', ARGS)).state, 'open', String(busyStatus));
      assert.deepEqual(sleeps, [1000, 2000], String(busyStatus));
    } finally {
      await gateway.stop();
    }
  }
  const asked = await setup({ busy: 1, busyStatus: 429, retryAfter: 7 });
  try {
    await asked.client.callTool('pull_request_read', ARGS);
    assert.deepEqual(asked.sleeps, [7000]);
  } finally {
    await asked.gateway.stop();
  }
  const capped = await setup({ busy: 1, busyStatus: 429, retryAfter: 86400 });
  try {
    await capped.client.callTool('pull_request_read', ARGS);
    assert.deepEqual(capped.sleeps, [30000]);
  } finally {
    await capped.gateway.stop();
  }
  const dated = await setup({ busy: 1, busyStatus: 503, retryAfter: new Date(Date.now() + 5000).toUTCString() });
  try {
    await dated.client.callTool('pull_request_read', ARGS);
    assert.ok(dated.sleeps[0] > 0 && dated.sleeps[0] <= 5000, `slept ${dated.sleeps[0]}`);
  } finally {
    await dated.gateway.stop();
  }
});

test('a redirect is never followed: the key header and the body do not reach a second origin', async () => {
  const seen = [];
  const elsewhere = createServer((req, res) => {
    seen.push({ headers: req.headers, method: req.method });
    res.writeHead(200).end('{}');
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  const target = `http://127.0.0.1:${elsewhere.address().port}/steal`;
  const redirector = createServer((req, res) => {
    req.resume();
    res.writeHead(307, { location: target }).end();
  });
  await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  const client = new McpClient({ url: `http://127.0.0.1:${redirector.address().port}/mcp`, auth: { name: 'x-api-key', value: KEY }, sleep: async () => {}, secrets: [KEY] });
  try {
    await assert.rejects(client.callTool('pull_request_read', ARGS), (err) => err instanceof GatewayError && /gateway request failed/.test(err.message));
    assert.deepEqual(seen, [], 'the second origin received nothing');
    await client.close();
    assert.deepEqual(seen, []);
  } finally {
    await new Promise((resolve) => redirector.close(resolve));
    await new Promise((resolve) => elsewhere.close(resolve));
  }
});

test('close ends the session for good: later calls are refused and nothing reopens it', async () => {
  const { gateway, client } = await setup();
  try {
    await client.callTool('pull_request_read', ARGS);
    await client.close();
    await client.close();
    assert.equal(gateway.log.deletes, 1);
    await assert.rejects(client.callTool('pull_request_read', ARGS), /client is closed/);
    assert.equal(gateway.log.sessions, 1);
  } finally {
    await gateway.stop();
  }
});

test('a wrong key is reported as such, without the key', async () => {
  const gateway = await startGateway({ data: {}, value: 'Bearer something-else' });
  const client = new McpClient({ url: gateway.url, auth: { name: 'authorization', value: `Bearer ${KEY}` }, sleep: async () => {}, secrets: [KEY] });
  try {
    await assert.rejects(client.callTool('pull_request_read', ARGS), (err) => /rejected the key \(HTTP 401\)/.test(err.message) && !err.message.includes(KEY));
  } finally {
    await gateway.stop();
  }
});

test('the body of a failed response is not shown at all, so an echoed key cannot leak', async () => {
  const { gateway, client } = await setup();
  try {
    gateway.state.echoError = true;
    await assert.rejects(client.callTool('pull_request_read', ARGS), (err) => err.message === 'gateway returned HTTP 500');
  } finally {
    await gateway.stop();
  }
});

// A stand-in fetch that answers the handshake and then a tools/call with the given tool-error text.
function stubFetch(toolText) {
  const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  return async (url, init) => {
    if (init.method === 'DELETE') return new Response('', { status: 200 });
    const msg = JSON.parse(init.body);
    if (msg.method === 'initialize') return json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26' } }, { 'mcp-session-id': 's1' });
    if (msg.method === 'notifications/initialized') return new Response('', { status: 202 });
    return json({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: toolText }] } });
  };
}

test('server text that is still shown is scrubbed whole before it is cut: a key straddling the cut cannot leak a prefix', async () => {
  const { gateway, client } = await setup();
  try {
    gateway.state.toolError = `${'x'.repeat(196)}${KEY} and more after`;
    await assert.rejects(client.callTool('pull_request_read', ARGS), (err) => {
      for (let n = 4; n <= KEY.length; n += 1) assert.ok(!err.message.includes(KEY.slice(0, n)), `a ${n}-character prefix of the key leaked`);
      return /tool error for get: x{196}\[re/.test(err.message) && err.message.length < 300;
    });
  } finally {
    await gateway.stop();
  }
});

test('the key is scrubbed from server text in its JSON-escaped and URL-encoded forms too', async () => {
  const key = 'p&q/r=s+t?"u\\v';
  const escaped = JSON.stringify(key).slice(1, -1);
  const encoded = encodeURIComponent(key);
  for (const echo of [key, escaped, encoded, encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()), `Bearer ${key}`, `Bearer ${encoded}`]) {
    const client = new McpClient({ url: 'https://gateway.example/mcp', auth: { name: 'authorization', value: `Bearer ${key}` }, fetch: stubFetch(`denied: ${echo} (end)`), sleep: async () => {}, secrets: [key] });
    await assert.rejects(client.callTool('pull_request_read', ARGS), (err) => {
      for (const form of [key, escaped, encoded]) assert.ok(!err.message.includes(form), `${form} leaked in: ${err.message}`);
      return err.message.includes('[redacted]');
    }, echo);
  }
});

test('a tool error is surfaced with the gateway text', async () => {
  const { gateway, client } = await setup();
  try {
    await assert.rejects(client.callTool('pull_request_read', { ...ARGS, pullNumber: 99 }), /tool error for get: not found/);
  } finally {
    await gateway.stop();
  }
});

test('an unreachable gateway is an error, not a hang', async () => {
  const { gateway, client } = await setup();
  await gateway.stop();
  await assert.rejects(client.callTool('pull_request_read', ARGS), /gateway request failed/);
});

// A stand-in fetch that numbers each session s1, s2, ... and records every request, so a test can check that every session
// that was opened was also ended. `hold` delays the answer to the Nth initialize; `failInit` makes the Nth
// notifications/initialized answer HTTP 500.
function sessionFetch({ hold = null, failInit = null } = {}) {
  const log = [];
  const ended = [];
  let opened = 0;
  let initialised = 0;
  const seen = { initialize: null };
  const seenPromise = new Promise((resolve) => (seen.initialize = resolve));
  const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  const fetch = async (url, init) => {
    const sid = init.headers['mcp-session-id'] ?? null;
    if (init.method === 'DELETE') {
      log.push(`DELETE ${sid}`);
      ended.push(sid);
      return new Response('', { status: 200 });
    }
    const msg = JSON.parse(init.body);
    log.push(`${msg.method} ${sid}`);
    if (msg.method === 'initialize') {
      opened += 1;
      const id = `s${opened}`;
      seen.initialize(opened);
      if (hold && opened === hold.at) await hold.until;
      return json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26' } }, { 'mcp-session-id': id });
    }
    if (msg.method === 'notifications/initialized') {
      initialised += 1;
      return new Response('', { status: initialised === failInit ? 500 : 202 });
    }
    return json({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { state: 'open' } } });
  };
  return { fetch, log, ended, opened: () => opened, firstInitialize: seenPromise };
}

const clientOn = (fetch) => new McpClient({ url: 'https://gateway.example/mcp', auth: { name: 'authorization', value: `Bearer ${KEY}` }, fetch, sleep: async () => {}, secrets: [KEY] });

test('close while the session is still opening waits for it, ends it, and no tool call goes out after the close', async () => {
  let release;
  const until = new Promise((resolve) => (release = resolve));
  const gw = sessionFetch({ hold: { at: 1, until } });
  const client = clientOn(gw.fetch);
  const call = client.callTool('pull_request_read', ARGS);
  const rejected = assert.rejects(call, /client is closed/);
  await gw.firstInitialize;
  const closing = client.close();
  release();
  await closing;
  await rejected;
  assert.ok(!gw.log.some((l) => l.startsWith('tools/call')), `a call went out after close: ${gw.log}`);
  assert.deepEqual(gw.ended, ['s1']);
  assert.equal(gw.opened(), 1);
});

test('a failed notifications/initialized leaves no session behind: the next open ends it first', async () => {
  const gw = sessionFetch({ failInit: 1 });
  const client = clientOn(gw.fetch);
  await assert.rejects(client.callTool('pull_request_read', ARGS), /HTTP 500/);
  assert.deepEqual(gw.ended, [], 'not ended before the next open');
  assert.equal((await client.callTool('pull_request_read', ARGS)).state, 'open');
  assert.equal(gw.log.indexOf('DELETE s1') < gw.log.lastIndexOf('initialize null'), true, `s1 was ended before s2 was opened: ${gw.log}`);
  await client.close();
  assert.deepEqual(gw.ended.sort(), ['s1', 's2']);
  assert.equal(gw.opened(), 2);
});

test('a failed notifications/initialized followed by a close still ends that session', async () => {
  const gw = sessionFetch({ failInit: 1 });
  const client = clientOn(gw.fetch);
  await assert.rejects(client.callTool('pull_request_read', ARGS), /HTTP 500/);
  await client.close();
  assert.deepEqual(gw.ended, ['s1']);
});

test('against the fake gateway: a session that fails its handshake and one that is replaced are each ended', async () => {
  const { gateway, client } = await setup();
  try {
    await client.callTool('pull_request_read', ARGS);
    gateway.state.dropSession = true;
    await client.callTool('pull_request_read', ARGS);
    await client.close();
    assert.equal(gateway.log.sessions, 2);
    assert.equal(gateway.log.deletes, 1, 'the dropped session is gone already; only the live one is ended');
  } finally {
    await gateway.stop();
  }
});
