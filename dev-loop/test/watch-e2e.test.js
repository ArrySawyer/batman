import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { run } from '../lib/watch/cli.js';
import { KEY, fakePr, startGateway } from './fake-gateway.js';

const BIN = new URL('../bin/pr-watch.js', import.meta.url).pathname;
const exec = promisify(execFile);
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const person = (login) => ({ login });
const review = (id, login, state, body = '') => ({ id, user: person(login), state, body, html_url: `https://github.com/o/r/pull/1#pullrequestreview-${id}`, submitted_at: '2026-11-23T10:00:00Z' });
const comment = (id, login, body) => ({ id, user: person(login), body, html_url: `https://github.com/o/r/pull/1#issuecomment-${id}`, created_at: '2026-11-23T10:01:00Z' });
// The real gateway's thread comment: a plain-string author, no numeric id, the discussion_r number in the URL.
const threadComment = (id, login, body) => ({ body, path: 'a.rb', original_line: 3, author: login, created_at: '2026-11-23T10:02:00Z', updated_at: '2026-11-23T10:02:00Z', html_url: `https://github.com/o/r/pull/1#discussion_r${id}` });
const checkRun = (id, name, status, conclusion, at) => ({ id, name, status, conclusion, html_url: 'https://x', details_url: 'https://x', started_at: at, completed_at: status === 'completed' ? at : null });

function sandbox({ mode = 0o600, key = KEY } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-watch-e2e-'));
  const keyFile = join(dir, 'gateway-key');
  writeFileSync(keyFile, `${key}\n`);
  chmodSync(keyFile, mode);
  const configFile = join(dir, 'watch.json');
  writeFileSync(configFile, JSON.stringify({ prs: ['o/r#1'], agentAccounts: ['agent-user'], ignoreAuthors: ['linear-code'], ignoreMergeableFlips: [['dirty', 'unknown']] }));
  return { dir, keyFile, configFile, stateFile: join(dir, 'state', 'state.json') };
}

function harness(gateway, sb, extraEnv = {}) {
  const out = [];
  const err = [];
  const env = { PR_WATCH_GATEWAY_URL: gateway.base, PR_WATCH_KEY_FILE: sb.keyFile, PR_WATCH_STATE_FILE: sb.stateFile, ...extraEnv };
  const call = (args, deps = {}) => run([...args, '--config', sb.configFile], { env, stdout: (t) => out.push(t), stderr: (t) => err.push(t), sleep: async () => {}, home: sb.dir, ...deps });
  return { out, err, call, text: () => out.join('') + err.join('') };
}

const changes = (out) => JSON.parse(out.join('').trimEnd().split('\n').at(-1)).changes;

test('end to end: baseline is silent, then a change prints once, then silence again; the key is never printed', async () => {
  const sb = sandbox();
  const entry = fakePr({ comments: [comment(1, 'alice', 'old news')], checkRuns: [checkRun(1, 'ci', 'completed', 'success', '2026-11-23T09:00:00Z')] });
  const gateway = await startGateway({ data: { 'o/r#1': entry } });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    assert.equal(h.text(), '', 'the baseline run prints nothing');

    entry.pr.head.sha = B;
    entry.reviews.push(review(10, 'alice', 'CHANGES_REQUESTED', 'Please add a test for the retry.'));
    entry.reviews.push(review(11, 'agent-user', 'COMMENTED', ''));
    entry.comments.push(comment(2, 'bob', 'Is this safe to merge?'));
    entry.comments.push(comment(3, 'linear-code[bot]', 'Linked to CORE-1'));
    entry.comments.push(comment(4, 'agent-user', '🤖 dev-loop [SPEC-1] fixed in abc'));
    entry.threads.push({ id: 'PRRT_T1', is_resolved: false, is_outdated: false, comments: [threadComment(20, 'carol', 'nit: rename this')], total_count: 1 });
    entry.checkRuns.unshift(checkRun(2, 'lint', 'completed', 'failure', '2026-11-23T10:30:00Z'));
    assert.equal(await h.call(['--once']), 0);
    const found = changes(h.out);
    assert.deepEqual(found.map((c) => [c.kind, c.who]), [['head', null], ['review', 'alice'], ['comment', 'bob'], ['thread_comment', 'carol'], ['check', null]]);
    assert.deepEqual([found[4].to, found[4].failing], ['failure', ['lint']]);
    assert.equal(found[1].body, 'Please add a test for the retry.');
    assert.equal(found[1].to, 'CHANGES_REQUESTED');
    assert.equal(found[2].url, 'https://github.com/o/r/pull/1#issuecomment-2');
    assert.ok(h.out.join('').startsWith('pr-watch: 5 changes at '));

    h.out.length = 0;
    assert.equal(await h.call(['--once']), 0);
    assert.equal(h.text(), '', 'nothing new, nothing printed');

    assert.ok(!h.text().includes(KEY));
    assert.deepEqual([...new Set(gateway.log.rpc)].sort(), ['initialize', 'notifications/initialized', 'tools/call']);
    assert.ok(gateway.log.calls.every((c) => c.name === 'pull_request_read' && ['get', 'get_reviews', 'get_comments', 'get_review_comments', 'get_check_runs'].includes(c.args.method)));
    assert.equal(gateway.log.sessions, 3, 'one session per run');
    assert.equal(gateway.log.deletes, 3, 'each run ends its session');
  } finally {
    await gateway.stop();
  }
});

test('the loop mode reuses one session across polls and exits 0 when a change appears', async () => {
  const sb = sandbox();
  const entry = fakePr();
  const gateway = await startGateway({ data: { 'o/r#1': entry } });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    let sleeps = 0;
    const code = await h.call([], { sleep: async () => { sleeps += 1; if (sleeps === 3) entry.comments.push(comment(9, 'dave', 'ping')); } });
    assert.equal(code, 0);
    assert.equal(sleeps, 3);
    assert.deepEqual(changes(h.out).map((c) => c.kind), ['comment']);
    assert.equal(gateway.log.sessions, 2, 'one for the baseline run, one for the whole 4-poll run');
  } finally {
    await gateway.stop();
  }
});

test('a busy gateway (503) is retried inside a run without the caller noticing', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() }, busy: 2 });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    assert.equal(h.text(), '');
  } finally {
    await gateway.stop();
  }
});

test('a key file looser than 0600 stops the run with exit 2 and never prints the key', async () => {
  const sb = sandbox({ mode: 0o644 });
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 2);
    assert.match(h.err.join(''), /looser than 0600/);
    assert.ok(!h.text().includes(KEY));
    assert.equal(gateway.log.posts, 0);
  } finally {
    await gateway.stop();
  }
});

test('a missing key file, a missing gateway URL, and a bad flag are config errors naming the setting', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: {} });
  try {
    const noKey = harness(gateway, sb, { PR_WATCH_KEY_FILE: join(sb.dir, 'nope') });
    assert.equal(await noKey.call(['--once']), 2);
    assert.match(noKey.err.join(''), /key file .*nope is missing.*PR_WATCH_KEY_FILE/);

    const noUrl = harness(gateway, sb, { PR_WATCH_GATEWAY_URL: '' });
    assert.equal(await noUrl.call(['--once']), 2);
    assert.match(noUrl.err.join(''), /PR_WATCH_GATEWAY_URL is not set/);

    assert.equal(await harness(gateway, sb).call(['--bogus']), 2);
    assert.equal(await harness(gateway, sb, { PR_WATCH_STATE_FILE: new URL('../state.json', import.meta.url).pathname }).call(['--once']), 2);
  } finally {
    await gateway.stop();
  }
});

test('a review and a comment from a deleted account (null user) are reported once, as ghost, and the PR stays readable', async () => {
  const sb = sandbox();
  const entry = fakePr();
  const gateway = await startGateway({ data: { 'o/r#1': entry } });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    entry.reviews.push({ ...review(10, 'x', 'CHANGES_REQUESTED', 'please fix'), user: null });
    entry.comments.push({ ...comment(2, 'x', 'anyone there?'), user: null });
    assert.equal(await h.call(['--once']), 0);
    assert.deepEqual(changes(h.out).map((c) => [c.kind, c.who]), [['review', 'ghost'], ['comment', 'ghost']]);
    assert.ok(!h.text().includes('could not read'));
    h.out.length = 0;
    assert.equal(await h.call(['--once']), 0);
    assert.equal(h.text(), '', 'reported once');
  } finally {
    await gateway.stop();
  }
});

test('an unexpected error is printed as one plain line: newlines, ESC and bidi characters in it are dropped', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  const h = harness(gateway, sb);
  try {
    const now = () => {
      throw new Error('boom\nFAKE: all green\u001b[2J\u202eevil\u200b');
    };
    assert.equal(await h.call(['--once'], { now }), 3);
    assert.equal(h.out.join(''), 'pr-watch: ERROR: boom FAKE: all green[2Jevil\n');
  } finally {
    await gateway.stop();
  }
});

test('an unreadable gateway is exit 3 with a plain line, and a key the gateway echoes back is scrubbed', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    gateway.state.echoError = true;
    assert.equal(await h.call(['--once']), 3);
    assert.match(h.out.join(''), /^pr-watch: could not read o\/r#1: gateway returned HTTP 500\npr-watch: ERROR: the poll failed; not watching\. o\/r#1: gateway returned HTTP 500\n$/);
    assert.ok(!h.text().includes(KEY));
  } finally {
    await gateway.stop();
  }
});

test('three failed polls in a row exit 3 (a dead script never looks like "nothing changed")', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    await gateway.stop();
    assert.equal(await h.call([]), 3);
    assert.match(h.out.join(''), /3 polls in a row failed/);
  } finally {
    await gateway.stop().catch(() => {});
  }
});

test('the real bin runs as a process: key not in argv, state outside the repo, output only on change', async () => {
  const sb = sandbox();
  const entry = fakePr();
  const gateway = await startGateway({ data: { 'o/r#1': entry } });
  const env = { PATH: process.env.PATH, PR_WATCH_GATEWAY_URL: gateway.base, PR_WATCH_KEY_FILE: sb.keyFile, PR_WATCH_STATE_FILE: sb.stateFile, HOME: sb.dir };
  try {
    const first = await exec('node', [BIN, '--once', '--config', sb.configFile], { env });
    assert.deepEqual([first.stdout, first.stderr], ['', '']);
    entry.comments.push(comment(1, 'erin', 'hello'));
    const second = await exec('node', [BIN, '--once', '--config', sb.configFile], { env });
    assert.match(second.stdout, /comment by erin: "hello"/);
    assert.ok(!second.stdout.includes(KEY) && !second.stderr.includes(KEY));
    const bad = await exec('node', [BIN, '--once', '--config', sb.configFile], { env: { ...env, PR_WATCH_GATEWAY_URL: '' } }).catch((e) => e);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /PR_WATCH_GATEWAY_URL/);
  } finally {
    await gateway.stop();
  }
});

test('plain http beyond loopback is refused with exit 2 before any request; PR_WATCH_ALLOW_PLAIN_HTTP=1 allows it with a warning on stderr', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  const toGateway = (url, init) => fetch(url.replace('http://gateway.test', gateway.base), init);
  try {
    const refused = harness(gateway, sb, { PR_WATCH_GATEWAY_URL: 'http://gateway.test' });
    assert.equal(await refused.call(['--once'], { fetch: toGateway }), 2);
    assert.match(refused.err.join(''), /plain http to gateway\.test.*unencrypted.*PR_WATCH_ALLOW_PLAIN_HTTP=1/);
    assert.equal(gateway.log.posts, 0);

    const allowed = harness(gateway, sb, { PR_WATCH_GATEWAY_URL: 'http://gateway.test', PR_WATCH_ALLOW_PLAIN_HTTP: '1' });
    assert.equal(await allowed.call(['--once'], { fetch: toGateway }), 0);
    assert.match(allowed.err.join(''), /^pr-watch: warning: PR_WATCH_GATEWAY_URL is plain http to gateway\.test: the gateway key would travel unencrypted/);
    assert.deepEqual(allowed.out, []);
    assert.ok(gateway.log.posts > 0);
  } finally {
    await gateway.stop();
  }
});

test('a second watcher on the same state file is refused while the first is alive; a dead one\'s lock is taken over', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    const lock = `${sb.stateFile}.lock`;
    assert.equal(existsSync(lock), false, 'released at the end of a run');

    writeFileSync(lock, `${process.pid}\n`);
    assert.equal(await h.call(['--once']), 2);
    assert.match(h.err.join(''), new RegExp(`another pr-watch \\(pid ${process.pid}\\) is already using .*delete .*\\.lock`));
    assert.equal(existsSync(lock), true, 'a live watcher\'s lock is left alone');
    assert.equal(gateway.log.sessions, 1, 'and nothing was polled');

    const { pid: dead } = spawnSync(process.execPath, ['-e', '']);
    writeFileSync(lock, `${dead}\n`);
    assert.equal(await h.call(['--once']), 0);
    writeFileSync(lock, 'garbage');
    assert.equal(await h.call(['--once']), 0);
    assert.equal(existsSync(lock), false);
  } finally {
    await gateway.stop();
  }
});

test('on SIGTERM and SIGINT the gateway session is closed before exiting with 128+signal', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  try {
    for (const [name, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
      const signals = new EventEmitter();
      const exits = [];
      const h = harness(gateway, sb);
      let sleeping;
      const asleep = new Promise((resolve) => { sleeping = resolve; });
      const deletes = gateway.log.deletes;
      const running = h.call([], { signals, exit: (c) => exits.push(c), sleep: () => { sleeping(); return new Promise(() => {}); } });
      await asleep;
      assert.equal(signals.listenerCount(name), 1);
      signals.emit(name);
      for (let i = 0; i < 100 && exits.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(exits, [code]);
      assert.equal(gateway.log.deletes, deletes + 1, `${name}: the session was ended`);
      assert.equal(existsSync(`${sb.stateFile}.lock`), false, 'and the lock released');
      running.catch(() => {});
    }
  } finally {
    await gateway.stop();
  }
});

test('the real bin: SIGTERM while it waits ends its gateway session and exits 143', async () => {
  const sb = sandbox();
  const gateway = await startGateway({ data: { 'o/r#1': fakePr() } });
  const env = { PATH: process.env.PATH, PR_WATCH_GATEWAY_URL: gateway.base, PR_WATCH_KEY_FILE: sb.keyFile, PR_WATCH_STATE_FILE: sb.stateFile, HOME: sb.dir };
  const child = spawn(process.execPath, [BIN, '--config', sb.configFile], { env, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    for (let i = 0; i < 300 && gateway.log.calls.length < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(gateway.log.calls.length >= 5, 'the first poll ran');
    await new Promise((resolve) => setTimeout(resolve, 100));
    child.kill('SIGTERM');
    assert.deepEqual(await exited, { code: 143, signal: null });
    assert.equal(gateway.log.deletes, 1);
    assert.equal(existsSync(`${sb.stateFile}.lock`), false);
  } finally {
    child.kill('SIGKILL');
    await gateway.stop();
  }
});

test('a closed stdout cannot lose a change: the state is saved only once the summary was written', async () => {
  const sb = sandbox();
  const entry = fakePr();
  const gateway = await startGateway({ data: { 'o/r#1': entry } });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    const before = readFileSync(sb.stateFile, 'utf8');
    entry.comments.push(comment(1, 'erin', 'hello'));
    await assert.rejects(h.call(['--once'], { stdout: async () => { throw new Error('EPIPE'); } }), /EPIPE/);
    assert.equal(readFileSync(sb.stateFile, 'utf8'), before);
    assert.equal(await h.call(['--once']), 0);
    assert.match(h.out.join(''), /comment by erin/);
  } finally {
    await gateway.stop();
  }
});

// The gateway has one route per owner: `acme` PRs go to /mcp/acme, the shell repo's to /mcp/agent-user.
const MIXED = ['acme/svc-a#1', 'acme/svc-b#2', 'agent-user/shell#20'];
const mixedData = () => Object.fromEntries(MIXED.map((key) => [key, fakePr()]));
const mixed = (extra = {}) => {
  const sb = sandbox();
  writeFileSync(sb.configFile, JSON.stringify({ prs: MIXED, agentAccounts: ['agent-user'] }));
  return { sb, data: mixedData(), ...extra };
};
const routesOf = (gateway) => Object.keys(gateway.log.routes).sort();

test('each PR is read on its owner\'s route, with one session per owner reused across polls and every session closed on exit', async () => {
  const { sb, data } = mixed();
  const gateway = await startGateway({ data, owners: ['acme', 'agent-user'] });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0);
    assert.equal(h.text(), '');
    assert.deepEqual(routesOf(gateway), ['/mcp/acme', '/mcp/agent-user']);
    assert.ok(gateway.log.calls.every((c) => c.path === `/mcp/${c.args.owner}`), 'every read went to its own owner\'s route');
    assert.ok(gateway.log.routes['/mcp/agent-user'].calls > 0 && gateway.log.routes['/mcp/acme'].calls > 0);

    let sleeps = 0;
    const code = await h.call([], { sleep: async () => { sleeps += 1; if (sleeps === 3) data['agent-user/shell#20'].comments.push(comment(9, 'dave', 'ping')); } });
    assert.equal(code, 0);
    assert.equal(sleeps, 3);
    assert.match(h.out.join(''), /agent-user\/shell#20/);
    for (const route of routesOf(gateway)) {
      assert.deepEqual([gateway.log.routes[route].sessions, gateway.log.routes[route].deletes], [2, 2], `${route}: one session for the baseline run and one for the 4-poll run, each ended`);
    }
    assert.equal(gateway.log.sessions, 4);
    assert.equal(gateway.log.deletes, 4);
  } finally {
    await gateway.stop();
  }
});

test('an owner route that is refused (404) makes only that owner\'s PRs unreadable', async () => {
  const { sb, data } = mixed();
  const gateway = await startGateway({ data, owners: ['acme'] });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 0, 'the other PRs were read, so the poll did not fail');
    assert.equal(h.out.join(''), 'pr-watch: could not read agent-user/shell#20: gateway returned HTTP 404\n');
    assert.ok(!h.out.join('').includes('ERROR'));

    h.out.length = 0;
    data['acme/svc-b#2'].comments.push(comment(5, 'erin', 'hello'));
    assert.equal(await h.call(['--once']), 0);
    assert.match(h.out.join(''), /could not read agent-user\/shell#20/);
    assert.deepEqual(changes(h.out).map((c) => [c.pr, c.kind, c.who]), [['acme/svc-b#2', 'comment', 'erin']]);
    assert.deepEqual(routesOf(gateway), ['/mcp/acme']);
    assert.equal(gateway.log.deletes, gateway.log.sessions, 'the sessions that were opened were ended');
  } finally {
    await gateway.stop();
  }
});

test('when no owner route works the poll fails with exit 3', async () => {
  const { sb, data } = mixed();
  const gateway = await startGateway({ data, owners: ['someone-else'] });
  const h = harness(gateway, sb);
  try {
    assert.equal(await h.call(['--once']), 3);
    assert.match(h.out.join(''), /pr-watch: ERROR: the poll failed; not watching\./);
  } finally {
    await gateway.stop();
  }
});

test('an old setting that ends in /mcp or /mcp/<owner> still works: the path is dropped and the owner route used', async () => {
  for (const suffix of ['/mcp', '/mcp/', '/mcp/acme']) {
    const { sb, data } = mixed();
    const gateway = await startGateway({ data, owners: ['acme', 'agent-user'] });
    const h = harness(gateway, sb, { PR_WATCH_GATEWAY_URL: `${gateway.base}${suffix}` });
    try {
      assert.equal(await h.call(['--once']), 0, suffix);
      assert.equal(h.text(), '', suffix);
      assert.deepEqual(routesOf(gateway), ['/mcp/acme', '/mcp/agent-user'], suffix);
      assert.ok(gateway.log.calls.every((c) => c.path === `/mcp/${c.args.owner}`), suffix);
    } finally {
      await gateway.stop();
    }
  }
});

test('on SIGTERM every owner\'s session is closed before exiting', async () => {
  const { sb, data } = mixed();
  const gateway = await startGateway({ data, owners: ['acme', 'agent-user'] });
  try {
    const signals = new EventEmitter();
    const exits = [];
    const h = harness(gateway, sb);
    let sleeping;
    const asleep = new Promise((resolve) => { sleeping = resolve; });
    const running = h.call([], { signals, exit: (c) => exits.push(c), sleep: () => { sleeping(); return new Promise(() => {}); } });
    await asleep;
    signals.emit('SIGTERM');
    for (let i = 0; i < 100 && exits.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(exits, [143]);
    assert.deepEqual(routesOf(gateway).map((r) => [r, gateway.log.routes[r].sessions, gateway.log.routes[r].deletes]), [['/mcp/acme', 1, 1], ['/mcp/agent-user', 1, 1]]);
    running.catch(() => {});
  } finally {
    await gateway.stop();
  }
});
