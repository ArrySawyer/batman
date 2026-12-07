import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../lib/cli.js';
import { FAIL_TEXT, snap } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/dev-loop.js', import.meta.url));

function call(argv, stdin = '') {
  let out = '';
  let err = '';
  const code = run(argv, { stdin: () => stdin, stdout: (t) => (out += t), stderr: (t) => (err += t), env: {} });
  return { code, out, err };
}

test('next reads a snapshot from stdin and prints a decision', () => {
  const { code, out } = call(['next'], JSON.stringify(snap()));
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).action, 'build');
});

test('next reads a snapshot from a file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-loop-'));
  const file = join(dir, 'snap.json');
  writeFileSync(file, JSON.stringify(snap({ ticket: { status: 'draft' } })));
  assert.equal(JSON.parse(call(['next', file]).out).action, 'skip');
});

test('plan prints decisions and the dispatch list', () => {
  const { out } = call(['plan'], JSON.stringify({ tickets: [snap()] }));
  assert.deepEqual(JSON.parse(out).dispatch, ['T-1']);
});

test('next and plan handle a draft ticket that waits for another PR', () => {
  const waiting = (state) => snap({ ticket: { status: 'draft' }, waitsFor: { value: 'acme/lib#12', pr: 'acme/lib#12', state } });
  const merged = JSON.parse(call(['next'], JSON.stringify(waiting('merged'))).out);
  assert.deepEqual([merged.action, merged.setStatus], ['wait', 'ready']);
  const open = JSON.parse(call(['plan'], JSON.stringify({ tickets: [waiting('open')] })).out);
  assert.deepEqual([open.watch, open.done], [['T-1'], true]);
  assert.equal(JSON.parse(call(['next'], JSON.stringify(waiting('closed'))).out).action, 'needs_human');
});

test('verdict exits 0 for a valid review and 1 for an invalid one', () => {
  const ok = call(['verdict'], FAIL_TEXT);
  assert.equal(ok.code, 0);
  assert.equal(JSON.parse(ok.out).verdict, 'FAIL');
  const bad = call(['verdict'], 'looks fine');
  assert.equal(bad.code, 1);
  assert.equal(JSON.parse(bad.out).verdict, 'INVALID');
});

test("state render and parse: the PR ticket's state.json", () => {
  const rendered = JSON.parse(call(['state', 'render'], JSON.stringify({ cycle: 1, round: 2, run: 'fix', at: 1793880000, extra: 1 })).out);
  assert.deepEqual(rendered, { schemaVersion: 1, cycle: 1, round: 2, run: 'fix', at: 1793880000 });
  assert.equal(JSON.parse(call(['state', 'parse'], JSON.stringify(rendered)).out).round, 2);
  assert.equal(call(['state', 'parse'], 'null').out.trim(), 'null');
  const old = call(['state', 'parse'], '"dev-loop-state: cycle=1 round=0"');
  assert.equal(old.code, 2, 'the old dev-loop-state line is not a state.json');
  const newer = call(['state', 'parse'], JSON.stringify({ schemaVersion: 9 }));
  assert.equal(newer.code, 2);
  assert.match(JSON.parse(newer.err).error, /newer than this dev-loop understands/);
});

test('feedback lists the people\'s comments no agent has answered, using the configured marker', () => {
  const comment = (id, body) => ({ id, author: 'dev', body, url: `u${id}`, createdAt: `2026-11-05T10:0${id}:00Z` });
  const input = { threads: [{ id: 'PRRT_1', resolved: false, outdated: false, path: 'a.rb', line: 3, comments: [comment(1, 'rename'), comment(2, '🤖 dev-loop Fixed in abc1234\nRe: 1'), comment(3, 'again')] }], comments: [comment(4, '🤖 dev-loop [B-1] x')] };
  const { code, out } = call(['feedback'], JSON.stringify(input));
  assert.equal(code, 0);
  const result = JSON.parse(out);
  assert.equal(result.count, 1);
  assert.deepEqual(result.pending.map((p) => [p.id, p.kind, p.threadId]), [['3', 'inline', 'PRRT_1']]);
  assert.equal(JSON.parse(call(['config']).out).agentMarker, '🤖 dev-loop');
});

test('feedback exits 2, and prints nothing, for a partial or failed read instead of reporting nothing pending', () => {
  const thread = { id: 'T1', is_resolved: false, comments: [{ body: 'x', author: 'dev', html_url: 'https://github.com/O/R/pull/1#discussion_r5' }] };
  const partial = { threads: { review_threads: [thread], pageInfo: { hasNextPage: true, endCursor: 'c' } } };
  for (const input of [partial, { threads: 'Error: 502 Bad Gateway' }, { threads: { message: 'Not Found' } }, { comments: 'timeout' }]) {
    const { code, out, err } = call(['feedback'], JSON.stringify(input));
    assert.equal(code, 2, JSON.stringify(input));
    assert.equal(out, '');
    assert.ok(JSON.parse(err).error);
  }
  assert.match(JSON.parse(call(['feedback'], JSON.stringify(partial)).err).error, /hasNextPage/);
  const whole = { threads: { review_threads: [thread], pageInfo: { hasNextPage: false } } };
  assert.equal(JSON.parse(call(['feedback'], JSON.stringify(whole)).out).count, 1);
});

test('the PR body marker command is gone', () => {
  const { code, err } = call(['marker', 'parse'], '<!-- dev-loop: cycle=1 round=0 -->');
  assert.equal(code, 2);
  assert.match(JSON.parse(err).error, /unknown command "marker"/);
});

test('plan reads now from its input', () => {
  const { code, out } = call(['plan'], JSON.stringify({ now: '2026-11-05T12:00:00Z', tickets: [snap({ now: undefined })] }));
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).done, false);
});

test('config prints the resolved config', () => {
  assert.equal(JSON.parse(call(['config']).out).maxRounds, 3);
});

test('bad input exits 2 with a JSON error on stderr', () => {
  for (const [argv, stdin] of [[['next'], 'not json'], [['next'], '{}'], [['next'], JSON.stringify(snap({ addressReview: true }))], [['next'], JSON.stringify(snap({ answer: { override: 'merge' } }))], [['next'], JSON.stringify(snap({ defaultBranch: null }))], [['feedback'], 'not json'], [['feedback'], '[]'], [['frobnicate'], ''], [['state', 'apply'], 'x'], [['config', '--config', '/nope.json'], '']]) {
    const { code, err } = call(argv, stdin);
    assert.equal(code, 2, argv.join(' '));
    assert.ok(JSON.parse(err).error);
  }
});

test('no command prints usage and exits 2; --help exits 0', () => {
  assert.equal(call([]).code, 2);
  assert.equal(call(['--help']).code, 0);
});

test('the bin runs end to end', () => {
  const result = spawnSync(process.execPath, [BIN, 'next'], { input: JSON.stringify(snap()), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).setStatus, 'building');
});

test('plan takes PR tickets with build tickets and dispatches build tickets by id', () => {
  const buildTickets = [
    { id: 'T-11', branch: 'feat/t-11-a', status: 'draft' },
    { id: 'T-12', branch: 'feat/t-12-b', status: 'draft', blockedBy: ['T-11'] },
  ];
  const { code, out } = call(['plan'], JSON.stringify({ tickets: [snap({ buildTickets })] }));
  assert.equal(code, 0);
  const result = JSON.parse(out);
  assert.deepEqual(result.dispatch, ['T-11']);
  assert.deepEqual(result.decisions[0].builds.map((b) => b.action), ['build', 'wait']);
});
