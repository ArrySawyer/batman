import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpClient } from '../lib/watch/mcp.js';
import { ReadError, aggregate, createReader } from '../lib/watch/reader.js';
import { KEY, fakePr, startGateway } from './fake-gateway.js';

const REF = { owner: 'o', repo: 'r', number: 1, key: 'o/r#1' };

const review = (id, login, state = 'COMMENTED', body = '') => ({ id, user: { login }, state, ...(body ? { body } : {}), html_url: `https://github.com/o/r/pull/1#pullrequestreview-${id}`, commit_id: 'abc', submitted_at: '2026-11-23T10:00:00Z', author_association: 'OWNER' });
const comment = (id, login, body = 'hi') => ({ id, user: { login }, body, html_url: `https://github.com/o/r/pull/1#issuecomment-${id}`, author_association: 'OWNER', created_at: '2026-11-23T10:00:00Z', updated_at: '2026-11-23T10:00:00Z' });
// The real gateway's thread shape: comments have a plain-string `author` and no numeric id (it is the discussion_r number).
const thread = (id, ...comments) => ({ id: `PRRT_${id}`, is_resolved: false, is_outdated: false, comments, total_count: comments.length });
const threadComment = (n, login, body = 'inline') => ({ body, path: 'a.rb', original_line: 3, author: login, created_at: '2026-11-23T10:00:00Z', updated_at: '2026-11-23T10:00:00Z', html_url: `https://github.com/o/r/pull/1#discussion_r${n}` });
const run = (id, name, status, conclusion, at = '2026-11-23T10:00:00Z') => ({ id, name, status, conclusion, html_url: 'https://x', details_url: 'https://x', started_at: at, completed_at: status === 'completed' ? at : null });

// A fake client that answers from a function and records every call.
function fakeClient(answer) {
  const calls = [];
  return { calls, callTool: async (name, args) => (calls.push({ name, args }), answer(args)) };
}

const base = {
  get: () => ({ state: 'open', merged: false, mergeable_state: 'DIRTY', html_url: 'https://github.com/o/r/pull/1', head: { sha: 'abc' } }),
  get_reviews: () => [],
  get_comments: () => [],
  get_review_comments: () => ({ review_threads: [], totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null } }),
  get_check_runs: () => ({ total_count: 0, check_runs: [] }),
};
const answer = (overrides = {}) => fakeClient((args) => ({ ...base, ...overrides })[args.method](args));
const snapshot = (client, options) => createReader({ client, ...options }).snapshot(REF);
const calls = (client, method) => client.calls.filter((c) => c.args.method === method);

test('a PR is normalised from the gateway outputs', async () => {
  const client = answer({
    get_reviews: () => [review(5, 'alice', 'APPROVED', 'ship it'), review(6, 'agent-user')],
    get_comments: () => [comment(6, 'bob'), comment(7, 'dependabot[bot]')],
    get_review_comments: () => ({ review_threads: [thread(1, threadComment(8, 'carol'))], totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null } }),
  });
  const snap = await snapshot(client);
  assert.deepEqual([snap.key, snap.head, snap.state, snap.merged, snap.mergeable], ['o/r#1', 'abc', 'open', false, 'dirty']);
  assert.deepEqual(snap.reviews.map((r) => [r.id, r.author, r.state, r.body, r.at]), [['5', 'alice', 'APPROVED', 'ship it', '2026-11-23T10:00:00Z'], ['6', 'agent-user', 'COMMENTED', '', '2026-11-23T10:00:00Z']]);
  assert.deepEqual(snap.comments.map((c) => [c.id, c.author, c.bot]), [['6', 'bob', false], ['7', 'dependabot[bot]', true]]);
  assert.deepEqual(snap.threadComments.map((c) => [c.id, c.author, c.url]), [['8', 'carol', 'https://github.com/o/r/pull/1#discussion_r8']], 'a thread comment id comes from the discussion_r in its URL');
  assert.deepEqual(snap.notes, []);
});

test('only the five read methods are ever requested, all through pull_request_read', async () => {
  const client = answer();
  await snapshot(client);
  assert.deepEqual([...new Set(client.calls.map((c) => c.args.method))].sort(), ['get', 'get_check_runs', 'get_comments', 'get_review_comments', 'get_reviews']);
  assert.ok(client.calls.every((c) => c.name === 'pull_request_read' && c.args.owner === 'o' && c.args.repo === 'r' && c.args.pullNumber === 1));
});

test('a page shorter than perPage is the last one: no extra empty page is fetched', async () => {
  const reviews = Array.from({ length: 7 }, (_, i) => review(i + 1, 'alice'));
  const client = answer({ get_reviews: (a) => reviews.slice((a.page - 1) * 3, a.page * 3) });
  const snap = await snapshot(client, { perPage: 3 });
  assert.equal(snap.reviews.length, 7);
  assert.deepEqual(calls(client, 'get_reviews').map((c) => c.args.page), [1, 2, 3], 'the third page had 1 of 3 rows');

  const exact = answer({ get_comments: (a) => (a.page === 1 ? [comment(1, 'a'), comment(2, 'b')] : []) });
  await snapshot(exact, { perPage: 2 });
  assert.equal(calls(exact, 'get_comments').length, 2, 'a full page is followed by one more, which comes back empty');

  const single = answer({ get_comments: () => [comment(1, 'a')] });
  await snapshot(single);
  assert.equal(calls(single, 'get_comments').length, 1);
});

test('a gateway that ignores `page` does not loop forever', async () => {
  const client = answer({ get_comments: () => [comment(1, 'a'), comment(2, 'b')] });
  const snap = await snapshot(client, { perPage: 2 });
  assert.equal(snap.comments.length, 2);
  assert.equal(calls(client, 'get_comments').length, 2);
});

test('review comments use cursor pagination (after, perPage) and threads are merged by comment id', async () => {
  const pages = {
    undefined: { review_threads: [thread(1, threadComment(1, 'a')), thread(2, threadComment(2, 'b'))], totalCount: 3, pageInfo: { hasNextPage: true, endCursor: 'c1' } },
    c1: { review_threads: [thread(2, threadComment(2, 'b'), threadComment(3, 'c'))], totalCount: 3, pageInfo: { hasNextPage: true, endCursor: 'c2' } },
    c2: { review_threads: [thread(3, threadComment(4, 'd'))], totalCount: 3, pageInfo: { hasNextPage: false, endCursor: null } },
  };
  const client = answer({ get_review_comments: (a) => pages[a.after] });
  const snap = await snapshot(client);
  assert.deepEqual(snap.threadComments.map((c) => c.id), ['1', '2', '3', '4']);
  const asks = calls(client, 'get_review_comments').map((c) => c.args);
  assert.deepEqual(asks.map((a) => a.after), [undefined, 'c1', 'c2']);
  assert.ok(asks.every((a) => a.perPage === 100 && !('page' in a)));
});

test('a cursor page that promises more but gives no cursor is an error, not a silent partial read', async () => {
  const client = answer({ get_review_comments: () => ({ review_threads: [], pageInfo: { hasNextPage: true } }) });
  await assert.rejects(snapshot(client), /no cursor/);
});

test('guessed shapes are not accepted: a missing field is a loud error', async () => {
  const noLogin = { id: 1, body: 'x', html_url: 'https://x#issuecomment-1' };
  await assert.rejects(snapshot(answer({ get_comments: () => [noLogin] })), /user\.login is missing/);
  await assert.rejects(snapshot(answer({ get_comments: () => [{ ...noLogin, Author: { Login: 'bob' } }] })), /user\.login is missing/);
  await assert.rejects(snapshot(answer({ get_comments: () => [{ ...comment(1, 'a'), id: undefined, ID: 1 }] })), /has no id/);
  const flat = { review_threads: [{ id: 'T', comments: [{ ...threadComment(1, 'a'), author: undefined, user: { login: 'a' } }], total_count: 1 }], pageInfo: { hasNextPage: false } };
  await assert.rejects(snapshot(answer({ get_review_comments: () => flat })), /author is missing/);
  const snake = { review_threads: [], pageInfo: { has_next_page: true, end_cursor: 'c' } };
  assert.equal((await snapshot(answer({ get_review_comments: () => snake }))).threadComments.length, 0, 'snake_case paging keys are ignored, not followed');
  await assert.rejects(snapshot(answer({ get: () => ({ state: 'open', head_sha: 'abc' }) })), /no head sha/);
});

test('a null user (a deleted account) is the author ghost and the PR stays readable', async () => {
  const client = answer({
    get_reviews: () => [{ ...review(5, 'x', 'APPROVED', 'ok'), user: null }],
    get_comments: () => [{ ...comment(6, 'x'), user: null }],
  });
  const snap = await snapshot(client);
  assert.deepEqual(snap.reviews.map((r) => [r.id, r.author, r.bot]), [['5', 'ghost', false]]);
  assert.deepEqual(snap.comments.map((c) => [c.id, c.author, c.bot]), [['6', 'ghost', false]]);
  for (const user of [{}, undefined]) await assert.rejects(snapshot(answer({ get_comments: () => [{ ...comment(8, 'x'), user }] })), /user\.login is missing/, 'no login, or no user at all, is still malformed');
});

test('a thread comment with no discussion_r number fails that read', async () => {
  const bad = { ...threadComment(1, 'a'), html_url: 'https://github.com/o/r/pull/1#issuecomment-1' };
  await assert.rejects(snapshot(answer({ get_review_comments: () => ({ review_threads: [thread(1, bad)], pageInfo: { hasNextPage: false } }) })), (err) => err instanceof ReadError && /discussion_r/.test(err.message));
});

test('a thread with no comments list is skipped with a note, never read as a comment', async () => {
  const broken = { id: 'PRRT_bad', is_resolved: false, body: 'looks like a comment', author: 'mallory', html_url: 'https://github.com/o/r/pull/1#discussion_r99' };
  const snap = await snapshot(answer({ get_review_comments: () => ({ review_threads: [broken, thread(2, threadComment(5, 'a'))], pageInfo: { hasNextPage: false } }) }));
  assert.deepEqual(snap.threadComments.map((c) => c.id), ['5']);
  assert.deepEqual(snap.notes, ['o/r#1: review thread PRRT_bad has no comments list; skipped']);
});

test('a thread with more comments than were returned says so', async () => {
  const long = { ...thread(1, threadComment(1, 'a'), threadComment(2, 'b')), total_count: 5 };
  const snap = await snapshot(answer({ get_review_comments: () => ({ review_threads: [long], pageInfo: { hasNextPage: false } }) }));
  assert.equal(snap.threadComments.length, 2);
  assert.deepEqual(snap.notes, ['o/r#1: review thread PRRT_1 has 5 comments but 2 were returned; later replies cannot be seen']);
});

test('check runs: every page is read to cover every check name, stopping at a short page', async () => {
  const runs = [run(3, 'test', 'completed', 'success'), run(2, 'build', 'completed', 'failure'), run(1, 'lint', 'completed', 'success')];
  const client = answer({ get_check_runs: (a) => ({ total_count: 3, check_runs: runs.slice((a.page - 1) * 2, a.page * 2) }) });
  const snap = await snapshot(client, { perPage: 2 });
  assert.deepEqual(snap.check, { state: 'failure', failing: ['build'], at: '2026-11-23T10:00:00Z' });
  assert.equal(calls(client, 'get_check_runs').length, 2);
});

test('no check runs means no check', async () => {
  assert.equal((await snapshot(answer())).check, null);
});

test('CI verdict: any check not completed makes it pending, even when others failed', () => {
  assert.equal(aggregate([run(1, 'a', 'in_progress', null), run(2, 'b', 'completed', 'success')]).state, 'pending');
  assert.equal(aggregate([run(1, 'a', 'queued', null), run(2, 'b', 'completed', 'failure')]).state, 'pending');
});

test('CI verdict: the last-finishing success cannot hide an earlier failure', () => {
  const verdict = aggregate([run(2, 'slow-job', 'completed', 'success', '2026-11-23T10:09:00Z'), run(1, 'fast-job', 'completed', 'failure', '2026-11-23T10:01:00Z')]);
  assert.deepEqual([verdict.state, verdict.failing], ['failure', ['fast-job']]);
});

test('CI verdict: cancelled, timed_out and action_required count as failures, listed by name', () => {
  const failed = ['cancelled', 'timed_out', 'action_required', 'failure'].map((c, i) => run(i + 1, `job-${c}`, 'completed', c));
  const verdict = aggregate([...failed, run(9, 'ok', 'completed', 'success')]);
  assert.equal(verdict.state, 'failure');
  assert.deepEqual(verdict.failing, ['job-action_required', 'job-cancelled', 'job-failure', 'job-timed_out']);
});

test('CI verdict: skipped and neutral are neutral, never the result on their own', () => {
  assert.equal(aggregate([run(1, 'a', 'completed', 'success'), run(2, 'b', 'completed', 'skipped', '2026-11-23T11:00:00Z')]).state, 'success', 'a last skipped job does not become the result');
  assert.equal(aggregate([run(1, 'a', 'completed', 'failure'), run(2, 'b', 'completed', 'skipped', '2026-11-23T11:00:00Z')]).state, 'failure');
  assert.equal(aggregate([run(1, 'a', 'completed', 'neutral'), run(2, 'b', 'completed', 'success')]).state, 'success');
});

test('CI verdict: only the latest run of each check name counts, so a green re-run replaces its failure', () => {
  const rerun = aggregate([run(5, 'build', 'completed', 'success', '2026-11-23T10:30:00Z'), run(2, 'build', 'completed', 'failure', '2026-11-23T10:00:00Z'), run(3, 'lint', 'completed', 'success')]);
  assert.deepEqual([rerun.state, rerun.failing], ['success', []]);
  const rerunning = aggregate([run(5, 'build', 'in_progress', null, '2026-11-23T10:30:00Z'), run(2, 'build', 'completed', 'failure', '2026-11-23T10:00:00Z')]);
  assert.equal(rerunning.state, 'pending', 'the re-run in progress is the latest run of that check');
});

test('CI verdict: a run without a status is an error, not a quiet pending', () => {
  assert.throws(() => aggregate([{ id: 1, name: 'a', conclusion: 'success' }]), /status is missing/);
});

test('a malformed read is an error: no head, not a list, an item with no id', async () => {
  await assert.rejects(snapshot(answer({ get: () => ({ state: 'open' }) })), /no head sha/);
  await assert.rejects(snapshot(answer({ get_reviews: () => 'nope' })), /did not return a list/);
  await assert.rejects(snapshot(answer({ get_comments: () => [{ body: 'x', user: { login: 'a' } }] })), /has no id/);
});

test('an endless list is refused rather than half read', async () => {
  let n = 0;
  const client = answer({ get_comments: () => Array.from({ length: 100 }, () => comment((n += 1), 'a')) });
  await assert.rejects(snapshot(client), /refusing a partial read/);
});

test('through the real client and the fake gateway: pages of 2 across every list', async () => {
  const entry = fakePr({
    reviews: [review(1, 'a'), review(2, 'b'), review(3, 'c')],
    comments: [comment(4, 'a'), comment(5, 'b'), comment(6, 'c')],
    threads: [thread(1, threadComment(7, 'a')), thread(2, threadComment(8, 'b')), thread(3, threadComment(9, 'c'))],
    checkRuns: [run(3, 'c', 'completed', 'success', '2026-11-23T10:02:00Z'), run(2, 'b', 'completed', 'failure', '2026-11-23T10:01:00Z'), run(1, 'a', 'completed', 'success', '2026-11-23T10:00:00Z')],
  });
  const gateway = await startGateway({ data: { 'o/r#1': entry } });
  const client = new McpClient({ url: gateway.url, auth: { name: 'authorization', value: `Bearer ${KEY}` }, sleep: async () => {}, secrets: [KEY] });
  try {
    const snap = await createReader({ client, perPage: 2 }).snapshot(REF);
    assert.deepEqual([snap.reviews.length, snap.comments.length, snap.threadComments.length, snap.check.state, snap.check.failing], [3, 3, 3, 'failure', ['b']]);
    assert.equal(gateway.log.sessions, 1);
  } finally {
    await client.close();
    await gateway.stop();
  }
});
