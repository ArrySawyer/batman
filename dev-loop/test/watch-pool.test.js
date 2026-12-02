import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GatewayError } from '../lib/watch/mcp.js';
import { OwnerClients } from '../lib/watch/pool.js';
import { KEY, fakePr, startGateway } from './fake-gateway.js';

const ARGS = { method: 'get', repo: 'r', pullNumber: 1 };

function poolOn(gateway) {
  return new OwnerClients({ base: gateway.base, auth: { name: 'authorization', value: `Bearer ${KEY}` }, sleep: async () => {}, secrets: [KEY] });
}

test('an owner that is not a GitHub owner name is refused before any request: empty, ".", "..", or anything outside [A-Za-z0-9-]', async () => {
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  const pool = poolOn(gateway);
  try {
    for (const owner of ['', '.', '..', '...', 'a/b', 'a b', 'a%2Fb', 'a?b', 'a#b', 'a.b', 'a_b', '../x', 'o\u202e', 'ö', 'o\n', undefined, null, 5]) {
      await assert.rejects(pool.callTool('pull_request_read', { ...ARGS, owner }), (err) => err instanceof GatewayError && /valid PR owner/.test(err.message), String(owner));
    }
    assert.equal(gateway.log.posts, 0, 'not even a handshake');
  } finally {
    await pool.close();
    await gateway.stop();
  }
});

test('a valid owner gets its own route, built from the owner as given (the allowed characters never change when URL-encoded)', async () => {
  const gateway = await startGateway({ data: { 'Some-Org1/r#1': fakePr() } });
  const pool = poolOn(gateway);
  try {
    assert.equal((await pool.callTool('pull_request_read', { ...ARGS, owner: 'Some-Org1' })).state, 'open');
    assert.deepEqual(Object.keys(gateway.log.routes), ['/mcp/Some-Org1']);
    await pool.close();
    assert.equal(gateway.log.deletes, gateway.log.sessions);
  } finally {
    await gateway.stop();
  }
});
