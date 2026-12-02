import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InputError } from '../lib/constants.js';
import { METHODS, RefusedCall, TOOL, assertAllowed } from '../lib/watch/allowlist.js';
import { assertOutsideRepo } from '../lib/watch/store.js';
import { EXAMPLE_WATCH_CONFIG, authHeader, loadKey, loadSettings, loadWatchConfig, parseRef } from '../lib/watch/settings.js';

const dir = mkdtempSync(join(tmpdir(), 'pr-watch-settings-'));
const write = (name, text, mode = 0o600) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  chmodSync(path, mode);
  return path;
};
const env = (extra = {}) => ({ PR_WATCH_GATEWAY_URL: 'https://gateway.example', ...extra });

test('the shipped watch.example.json loads, with the shipped ignores and an account to replace', () => {
  const config = loadWatchConfig(EXAMPLE_WATCH_CONFIG);
  assert.deepEqual(config.refs.map((r) => r.key), ['owner/repo#1']);
  assert.equal(config.agentMarker, '🤖 dev-loop');
  assert.ok(config.ignoreAuthors.includes('github-actions'));
  assert.ok(config.ignoreMergeableFlips.some(([a, b]) => a === 'dirty' && b === 'unknown'));
});

test('PR references are parsed and bad ones named', () => {
  assert.deepEqual(parseRef('o/repo.name#12'), { owner: 'o', repo: 'repo.name', number: 12, key: 'o/repo.name#12' });
  assert.throws(() => parseRef('o/repo'), /owner\/repo#123/);
  assert.throws(() => loadWatchConfig(write('bad.json', '{"prs":[]}')), /lists no PRs/);
  assert.throws(() => loadWatchConfig(write('bad2.json', '{"prs":["o/r#1"],"ignoreMergeableFlips":[["a"]]}')), /ignoreMergeableFlips/);
  assert.throws(() => loadWatchConfig(join(dir, 'nope.json')), InputError);
});

test('agentAccounts is required and duplicates collapse', () => {
  assert.throws(() => loadWatchConfig(write('none.json', '{"prs":["o/r#1"]}')), /agentAccounts/);
  const config = loadWatchConfig(write('min.json', '{"prs":["o/r#1","o/r#1"],"agentAccounts":["bot-user"]}'));
  assert.deepEqual(config.agentAccounts, ['bot-user']);
  assert.equal(config.refs.length, 1);
});

test('the gateway URL is required and named when missing', () => {
  assert.throws(() => loadSettings({}, '/home/u'), /PR_WATCH_GATEWAY_URL is not set/);
  assert.throws(() => loadSettings({ PR_WATCH_GATEWAY_URL: 'nonsense' }, '/home/u'), /PR_WATCH_GATEWAY_URL is not a valid URL/);
  assert.throws(() => loadSettings({ PR_WATCH_GATEWAY_URL: 'ftp://x/y' }, '/home/u'), /http or https/);
  assert.throws(() => loadSettings({ PR_WATCH_GATEWAY_URL: 'https://user:secret@x/y' }, '/home/u'), /must not contain credentials/);
});

test('the gateway URL is a base: an old /mcp or /mcp/<owner> path is dropped, any other prefix and the port are kept', () => {
  const base = (url) => loadSettings({ PR_WATCH_GATEWAY_URL: url, PR_WATCH_ALLOW_PLAIN_HTTP: '1' }, '/h').gatewayBase;
  for (const url of ['http://host.lima.internal:8770', 'http://host.lima.internal:8770/', 'http://host.lima.internal:8770/mcp', 'http://host.lima.internal:8770/mcp/', 'http://host.lima.internal:8770/mcp/acme', 'http://host.lima.internal:8770/mcp/agent-user/']) {
    assert.equal(base(url), 'http://host.lima.internal:8770', url);
  }
  assert.equal(base('https://gateway.example/gw/mcp'), 'https://gateway.example/gw');
  assert.equal(base('https://gateway.example/gw/'), 'https://gateway.example/gw');
  assert.equal(base('https://gateway.example:8443'), 'https://gateway.example:8443');
  assert.throws(() => loadSettings({ PR_WATCH_GATEWAY_URL: 'https://gateway.example/mcp?key=1' }, '/h'), /query or fragment/);
  assert.throws(() => loadSettings({ PR_WATCH_GATEWAY_URL: 'https://gateway.example/mcp#x' }, '/h'), /query or fragment/);
});

test('an owner that would be resolved away as a URL path segment is not a PR reference', () => {
  assert.throws(() => parseRef('../repo#1'), /invalid owner/);
  assert.throws(() => parseRef('./repo#1'), /invalid owner/);
});

test('defaults: key file, state file, header, tool, interval and runtime', () => {
  const s = loadSettings(env(), '/home/u');
  assert.equal(s.keyFile, '/home/u/.config/pr-watch/gateway-key');
  assert.equal(s.stateFile, '/home/u/.local/state/pr-watch/state.json');
  assert.equal(s.headerName, 'Authorization');
  assert.equal(s.intervalSec, 300);
  assert.equal(s.maxRuntimeMin, 110);
});

test('overrides come from the environment', () => {
  const s = loadSettings(env({ PR_WATCH_KEY_FILE: '/k', PR_WATCH_STATE_FILE: '/s', PR_WATCH_KEY_HEADER: 'X-Api-Key', PR_WATCH_INTERVAL_SEC: '120', PR_WATCH_MAX_RUNTIME_MIN: '30' }), '/home/u');
  assert.deepEqual([s.keyFile, s.stateFile, s.headerName, s.intervalSec, s.maxRuntimeMin], ['/k', '/s', 'X-Api-Key', 120, 30]);
});

test('the tool and methods cannot be configured: PR_WATCH_TOOL and PR_WATCH_METHODS are not read', () => {
  const s = loadSettings(env({ PR_WATCH_TOOL: 'list_secrets', PR_WATCH_METHODS: '{"reviews":"get_and_enable"}' }), '/home/u');
  assert.ok(!('allow' in s) && !('tool' in s) && !('methods' in s));
});

test('plain http: loopback is fine, anywhere else is refused unless PR_WATCH_ALLOW_PLAIN_HTTP=1, which warns', () => {
  for (const url of ['http://127.0.0.1:8080/mcp', 'http://localhost/mcp', 'http://[::1]:9/mcp', 'https://gateway.example/mcp']) {
    assert.deepEqual(loadSettings({ PR_WATCH_GATEWAY_URL: url }, '/h').warnings, [], url);
  }
  for (const url of ['http://gateway.example/mcp', 'http://host.lima.internal:8770/mcp', 'http://10.0.0.5/mcp', 'http://127.0.0.2/mcp']) {
    assert.throws(() => loadSettings({ PR_WATCH_GATEWAY_URL: url }, '/h'), /plain http to .*unencrypted.*PR_WATCH_ALLOW_PLAIN_HTTP=1/, url);
    for (const value of ['0', 'true', 'yes', '']) assert.throws(() => loadSettings({ PR_WATCH_GATEWAY_URL: url, PR_WATCH_ALLOW_PLAIN_HTTP: value }, '/h'), InputError, `${url} with ${value}`);
    const { warnings } = loadSettings({ PR_WATCH_GATEWAY_URL: url, PR_WATCH_ALLOW_PLAIN_HTTP: '1' }, '/h');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unencrypted/);
  }
  const lima = loadSettings({ PR_WATCH_GATEWAY_URL: 'http://host.lima.internal:8770', PR_WATCH_ALLOW_PLAIN_HTTP: '1' }, '/h').warnings[0];
  assert.match(lima, /plain http to host\.lima\.internal:8770: the gateway key would travel unencrypted \(on the Lima VM's link to its host, not the internet\)/);
  assert.doesNotMatch(loadSettings({ PR_WATCH_GATEWAY_URL: 'http://gateway.example', PR_WATCH_ALLOW_PLAIN_HTTP: '1' }, '/h').warnings[0], /Lima/);
  assert.deepEqual(loadSettings({ PR_WATCH_GATEWAY_URL: 'https://gateway.example/mcp', PR_WATCH_ALLOW_PLAIN_HTTP: '1' }, '/h').warnings, [], 'https needs no opt-in and does not warn');
});

test('the interval has a floor of 60 seconds and is named when wrong', () => {
  assert.throws(() => loadSettings(env({ PR_WATCH_INTERVAL_SEC: '30' }), '/h'), /PR_WATCH_INTERVAL_SEC must be a whole number of at least 60/);
  assert.throws(() => loadSettings(env({ PR_WATCH_INTERVAL_SEC: 'soon' }), '/h'), /PR_WATCH_INTERVAL_SEC/);
  assert.equal(loadSettings(env({ PR_WATCH_INTERVAL_SEC: '60' }), '/h').intervalSec, 60);
});

test('the key file must exist, be a file, and be 0600 or tighter', () => {
  assert.throws(() => loadKey(join(dir, 'absent')), /key file .* is missing/);
  assert.throws(() => loadKey(dir), /not a regular file/);
  for (const mode of [0o644, 0o640, 0o604, 0o660, 0o666]) {
    assert.throws(() => loadKey(write('loose', 'secret-key', mode)), /looser than 0600/, mode.toString(8));
  }
  assert.equal(loadKey(write('ok', 'secret-key\n', 0o600)), 'secret-key');
  assert.equal(loadKey(write('ro', 'secret-key', 0o400)), 'secret-key');
});

test('a bad key file is refused without quoting its content', () => {
  for (const [text, pattern] of [['', /is empty/], ['two words', /one line/], ['line1\nline2', /one line/]]) {
    assert.throws(() => loadKey(write('bad', text)), (err) => pattern.test(err.message) && !err.message.includes('two') && !err.message.includes('line1'));
  }
});

test('the permission error names the file and fix, never the key', () => {
  const path = write('loose2', 'super-secret-key', 0o644);
  assert.throws(() => loadKey(path), (err) => err.message.includes(path) && err.message.includes('chmod 600') && !err.message.includes('super-secret-key'));
});

test('Authorization carries a Bearer key; any other header carries the bare key', () => {
  assert.deepEqual(authHeader({ headerName: 'Authorization' }, 'k'), { name: 'Authorization', value: 'Bearer k' });
  assert.deepEqual(authHeader({ headerName: 'authorization' }, 'k'), { name: 'authorization', value: 'Bearer k' });
  assert.deepEqual(authHeader({ headerName: 'X-Api-Key' }, 'k'), { name: 'X-Api-Key', value: 'k' });
});

test('the allowlist is a frozen constant: one tool and exactly the five read methods', () => {
  assert.equal(TOOL, 'pull_request_read');
  assert.deepEqual(Object.values(METHODS).sort(), ['get', 'get_check_runs', 'get_comments', 'get_review_comments', 'get_reviews']);
  assert.ok(Object.isFrozen(METHODS));
  assert.throws(() => { METHODS.reviews = 'merge'; }, TypeError);
  for (const method of Object.values(METHODS)) assertAllowed(TOOL, { method });
});

test('assertAllowed refuses any other tool or method, whatever it looks like', () => {
  for (const tool of ['merge_pull_request', 'list_secrets', 'get_and_enable', 'read_and_publish', 'pull_request_review_write', 'get', undefined]) {
    assert.throws(() => assertAllowed(tool, { method: 'get' }), RefusedCall, String(tool));
  }
  for (const method of ['merge', 'create_comment', 'get_and_merge', 'list_reviews', 'GET', undefined]) {
    assert.throws(() => assertAllowed(TOOL, { method }), /not one of the five read methods/, String(method));
  }
  assert.throws(() => assertAllowed(TOOL, undefined), RefusedCall);
  assert.throws(() => assertAllowed(TOOL, {}), RefusedCall);
});

test('the state file may not be inside the repo', () => {
  assert.throws(() => assertOutsideRepo(new URL('../state.json', import.meta.url).pathname), /inside the repo/);
  assertOutsideRepo(join(dir, 'state.json'));
});

test('the outside-repo check resolves symlinks: a link into the repo does not hide it', () => {
  const repo = new URL('..', import.meta.url).pathname;
  const link = join(dir, 'into-repo');
  symlinkSync(repo, link);
  assert.throws(() => assertOutsideRepo(join(link, 'state.json')), /inside the repo/);
  assert.throws(() => assertOutsideRepo(join(link, 'not', 'yet', 'there', 'state.json')), /inside the repo/);
  const outside = join(dir, 'real');
  mkdirSync(outside);
  const fine = join(dir, 'to-outside');
  symlinkSync(outside, fine);
  assertOutsideRepo(join(fine, 'state.json'));
});
