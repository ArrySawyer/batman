import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT, watchLoop } from '../lib/watch/loop.js';
import { parseRef } from '../lib/watch/settings.js';

const dir = mkdtempSync(join(tmpdir(), 'pr-watch-loop-'));
let n = 0;
const statePath = () => join(dir, `state-${(n += 1)}`, 'state.json');

const config = {
  refs: [parseRef('o/r#1'), parseRef('o/r#2')],
  ignoreAuthors: ['linear-code'],
  agentAccounts: ['agent-user'],
  agentMarker: '🤖 dev-loop',
  ignoreMergeableFlips: [['dirty', 'unknown']],
};

const snap = (key, extra = {}) => ({ key, url: `https://x/${key}`, head: 'a'.repeat(40), state: 'open', merged: false, mergeable: 'clean', updatedAt: null, reviews: [], comments: [], threadComments: [], check: null, ...extra });
const comment = (id, author, body = 'hi') => ({ id: String(id), author, bot: false, body, url: `https://x/c${id}`, at: '2026-11-23T10:00:00Z', state: null });

// A fake gateway side: the snapshots it will return, or an Error to fail with.
function world() {
  const snaps = { 'o/r#1': snap('o/r#1'), 'o/r#2': snap('o/r#2') };
  return {
    snaps,
    reads: [],
    async snapshot(ref) {
      this.reads.push(ref.key);
      const s = snaps[ref.key];
      if (s instanceof Error) throw s;
      return structuredClone(s);
    },
  };
}

function harness(overrides = {}) {
  const out = [];
  const err = [];
  let clock = Date.parse('2026-11-23T10:00:00Z');
  const sleeps = [];
  const w = overrides.source ?? world();
  const opts = {
    config,
    source: w,
    statePath: statePath(),
    intervalSec: 300,
    maxRuntimeMin: 110,
    io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) },
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      await overrides.onSleep?.(sleeps.length);
    },
    ...overrides,
  };
  return { w, out, err, sleeps, opts, run: (extra = {}) => watchLoop({ ...opts, ...extra }), path: opts.statePath };
}

test('first run records a baseline silently, with no output, and writes the state file', async () => {
  const h = harness({ onSleep: () => { h.w.snaps['o/r#1'] = snap('o/r#1', { comments: [comment(9, 'alice')] }); } });
  assert.equal(existsSync(h.path), false);
  const code = await h.run({ once: true });
  assert.equal(code, EXIT.CHANGE);
  assert.deepEqual(h.out, []);
  const state = JSON.parse(readFileSync(h.path, 'utf8'));
  assert.deepEqual(Object.keys(state.prs), ['o/r#1', 'o/r#2']);
});

test('existing activity at the first run is not reported', async () => {
  const h = harness();
  h.w.snaps['o/r#1'] = snap('o/r#1', { comments: [comment(1, 'alice')], reviews: [{ id: '3', author: 'bob', bot: false, body: 'x', url: null, at: null, state: 'APPROVED' }] });
  await h.run({ once: true });
  assert.deepEqual(h.out, []);
  await h.run({ once: true });
  assert.deepEqual(h.out, []);
});

test('no output at all while nothing changed, across many polls, then exit 4 at the max runtime', async () => {
  const h = harness({ maxRuntimeMin: 20 });
  const code = await h.run();
  assert.equal(code, EXIT.REARM);
  assert.deepEqual(h.out, ['rearm: no change\n']);
  assert.deepEqual(h.sleeps, [300_000, 300_000, 300_000, 300_000]);
  assert.equal(h.w.reads.length, 2 * 5, 'two PRs polled five times');
});

test('the last sleep is cut short so the run ends at the max runtime, not after it', async () => {
  const h = harness({ maxRuntimeMin: 7 });
  await h.run();
  assert.deepEqual(h.sleeps, [300_000, 120_000]);
});

test('a change prints the summary, exits 0, and saves the state only after printing', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#2'] = snap('o/r#2', { comments: [comment(5, 'alice', 'please look')] });
  const before = readFileSync(h.path, 'utf8');
  let atPrint = null;
  const code = await h.run({ io: { stdout: (t) => { atPrint = readFileSync(h.path, 'utf8'); h.out.push(t); } } });
  assert.equal(code, EXIT.CHANGE);
  assert.equal(atPrint, before, 'state was still the old one when the summary was written');
  assert.notEqual(readFileSync(h.path, 'utf8'), before);
  assert.equal(h.out.length, 1);
  assert.ok(h.out[0].includes('comment by alice: "please look"'));
  assert.equal(JSON.parse(h.out[0].trimEnd().split('\n').at(-1)).changes[0].pr, 'o/r#2');
  // The same state is now the baseline: the next poll is quiet.
  h.out.length = 0;
  assert.equal(await h.run({ once: true }), EXIT.CHANGE);
  assert.deepEqual(h.out, []);
});

test('a crash while printing loses nothing: the next run reports the same change again', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = snap('o/r#1', { head: 'b'.repeat(40) });
  await assert.rejects(h.run({ io: { stdout: () => { throw new Error('pipe closed'); } } }), /pipe closed/);
  assert.equal(await h.run(), EXIT.CHANGE);
  assert.ok(h.out[0].includes('new commit'));
});

test('the loop keeps polling until something changes, and the change ends it with exit 0', async () => {
  const h = harness({ onSleep: (i) => { if (i === 2) h.w.snaps['o/r#1'] = snap('o/r#1', { state: 'closed', merged: true }); } });
  await h.run({ once: true });
  h.out.length = 0;
  h.w.reads.length = 0;
  assert.equal(await h.run(), EXIT.CHANGE);
  assert.equal(h.sleeps.length, 2);
  assert.ok(h.out[0].includes('PR open -> merged'));
});

test('--baseline records the present silently even when a state file exists', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = snap('o/r#1', { head: 'b'.repeat(40) });
  assert.equal(await h.run({ once: true, baseline: true }), EXIT.CHANGE);
  assert.deepEqual(h.out, []);
  assert.equal(await h.run({ once: true }), EXIT.CHANGE);
  assert.deepEqual(h.out, [], 'the new head is now the baseline');
});

test('a PR added to the config later is baselined silently, and one removed is dropped from the state', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#3'] = snap('o/r#3', { comments: [comment(1, 'alice')] });
  const wider = { ...config, refs: [parseRef('o/r#1'), parseRef('o/r#3')] };
  await h.run({ once: true, config: wider });
  assert.deepEqual(h.out, []);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(h.path, 'utf8')).prs), ['o/r#1', 'o/r#3']);
});

test('ignored mergeable flips stay silent across polls', async () => {
  const h = harness();
  h.w.snaps['o/r#1'] = snap('o/r#1', { mergeable: 'dirty' });
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = snap('o/r#1', { mergeable: 'unknown' });
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = snap('o/r#1', { mergeable: 'dirty' });
  await h.run({ once: true });
  assert.deepEqual(h.out, []);
});

test('when every PR fails 3 polls in a row it prints a plain error line and exits 3', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = new Error('gateway is busy');
  h.w.snaps['o/r#2'] = new Error('gateway is busy');
  const code = await h.run();
  assert.equal(code, EXIT.FAILURE);
  assert.equal(h.sleeps.length, 2);
  assert.equal(h.out.at(-1), 'pr-watch: ERROR: 3 polls in a row failed; not watching. o/r#1: gateway is busy; o/r#2: gateway is busy\n');
});

test('a good poll resets the failure count', async () => {
  const bad = new Error('boom');
  const down = () => { h.w.snaps['o/r#1'] = bad; h.w.snaps['o/r#2'] = bad; };
  const h = harness({ maxRuntimeMin: 40, onSleep: (i) => { if (i % 2 === 0) { h.w.snaps['o/r#1'] = snap('o/r#1'); h.w.snaps['o/r#2'] = snap('o/r#2'); } else down(); } });
  await h.run({ once: true });
  down();
  assert.equal(await h.run(), EXIT.REARM, 'never three failures in a row');
});

test('--once exits 3 straight away when no PR could be read', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = new Error('nope');
  h.w.snaps['o/r#2'] = new Error('nope');
  assert.equal(await h.run({ once: true }), EXIT.FAILURE);
  assert.match(h.out.at(-1), /pr-watch: ERROR: the poll failed; not watching\. o\/r#1: nope; o\/r#2: nope/);
});

test('one PR that can never be read does not kill the watcher: the others keep being reported', async () => {
  const h = harness({ maxRuntimeMin: 30, onSleep: (i) => { if (i === 4) h.w.snaps['o/r#2'] = snap('o/r#2', { head: 'c'.repeat(40) }); } });
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = new Error('HTTP 404 not found');
  h.out.length = 0;
  assert.equal(await h.run(), EXIT.CHANGE, 'ended by the real change on #2, not by #1 failing');
  assert.equal(h.sleeps.length, 4, 'well past three polls');
  assert.equal(h.out.filter((t) => t.includes('could not read')).length, 1, 'said once, not at every poll');
  assert.equal(h.out[0], 'pr-watch: could not read o/r#1: HTTP 404 not found\n');
  assert.ok(h.out[1].includes('new commit'));
});

test('a PR that recovers and fails again starts a new streak and is said again', async () => {
  const bad = new Error('flaky');
  const h = harness({ maxRuntimeMin: 30, onSleep: (i) => { h.w.snaps['o/r#1'] = [snap('o/r#1'), bad, bad, snap('o/r#1'), bad][i - 1] ?? snap('o/r#1'); } });
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = bad;
  h.out.length = 0;
  assert.equal(await h.run(), EXIT.REARM);
  assert.equal(h.out.filter((t) => t.includes('could not read o/r#1')).length, 3, 'three separate streaks: at the start, after the first recovery, and after the second');
});

test('when one PR cannot be read, changes on the others are still reported', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = new Error('gone');
  h.w.snaps['o/r#2'] = snap('o/r#2', { head: 'c'.repeat(40) });
  assert.equal(await h.run(), EXIT.CHANGE);
  assert.deepEqual(h.out.map((t) => t.split('\n')[0]), ['pr-watch: could not read o/r#1: gone', 'pr-watch: 1 change at 2026-11-23T10:00:00.000Z']);
});

test('a PR that could not be read keeps its previous record, so its change is reported when it comes back', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = new Error('gone');
  await h.run({ once: true });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(h.path, 'utf8')).prs), ['o/r#1', 'o/r#2']);
  h.w.snaps['o/r#1'] = snap('o/r#1', { head: 'b'.repeat(40) });
  h.out.length = 0;
  await h.run();
  assert.ok(h.out[0].includes('new commit'));
});

test('a --baseline poll where one PR fails keeps that PR\'s previous record, and re-baselines the rest', async () => {
  const h = harness();
  await h.run({ once: true });
  const before = JSON.parse(readFileSync(h.path, 'utf8')).prs;
  h.w.snaps['o/r#1'] = new Error('gone');
  h.w.snaps['o/r#2'] = snap('o/r#2', { head: 'c'.repeat(40) });
  assert.equal(await h.run({ once: true, baseline: true }), EXIT.CHANGE);
  const after = JSON.parse(readFileSync(h.path, 'utf8')).prs;
  assert.deepEqual(after['o/r#1'], before['o/r#1'], 'the unreadable PR was not wiped');
  assert.equal(after['o/r#2'].head, 'c'.repeat(40), 'the readable one was re-baselined silently');
  assert.deepEqual(h.out.filter((t) => !t.includes('could not read')), []);
});

test('the state is saved only after the (asynchronous) write of the summary has finished', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = snap('o/r#1', { head: 'b'.repeat(40) });
  const before = readFileSync(h.path, 'utf8');
  let release;
  const written = new Promise((resolve) => { release = resolve; });
  const pending = h.run({ io: { stdout: () => written, stderr: () => {} } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(readFileSync(h.path, 'utf8'), before, 'still the old state while the write is in flight');
  release();
  assert.equal(await pending, EXIT.CHANGE);
  assert.notEqual(readFileSync(h.path, 'utf8'), before);
});

test('a write that fails (closed pipe) leaves the old state, so the change is reported again', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = snap('o/r#1', { head: 'b'.repeat(40) });
  await assert.rejects(h.run({ io: { stdout: async () => { throw new Error('EPIPE'); }, stderr: () => {} } }), /EPIPE/);
  assert.equal(await h.run(), EXIT.CHANGE);
  assert.ok(h.out[0].includes('new commit'));
});

test('notes about what could not be seen are printed once, with the next summary or on their own', async () => {
  const noted = snap('o/r#1');
  noted.notes = ['o/r#1: review thread PRRT_1 has 5 comments but 2 were returned; later replies cannot be seen'];
  const h = harness({ maxRuntimeMin: 20 });
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = noted;
  h.out.length = 0;
  assert.equal(await h.run(), EXIT.REARM);
  assert.equal(h.out.filter((t) => t.includes('later replies cannot be seen')).length, 1, 'said once across five polls');
  assert.match(h.out[0], /^pr-watch: note: o\/r#1: review thread PRRT_1 has 5 comments but 2 were returned/);
  h.out.length = 0;
  h.w.snaps['o/r#2'] = snap('o/r#2', { head: 'd'.repeat(40) });
  h.w.snaps['o/r#1'] = { ...snap('o/r#1'), notes: ['o/r#1: another note'] };
  await h.run();
  assert.ok(h.out[0].includes('\nnote: o/r#1: another note\n'), 'a new note rides in the summary');
});

test('failure messages go through redact and are one line', async () => {
  const h = harness();
  await h.run({ once: true });
  h.w.snaps['o/r#1'] = new Error('failed with TOPSECRET\nFAKE LINE\u001b[2J');
  await h.run({ once: true, redact: (s) => s.replace('TOPSECRET', '[redacted]') });
  assert.equal(h.out[0], 'pr-watch: could not read o/r#1: failed with [redacted] FAKE LINE[2J\n');
});

test('an empty, corrupt or old-format state file is no baseline: a warning on stderr and a fresh silent baseline', async () => {
  for (const [text, why] of [['', /it is empty/], ['  \n', /it is empty/], ['{not json', /JSON/], ['{"version":1,"prs":{}}', /unexpected shape/], ['[]', /unexpected shape/]]) {
    const h = harness();
    await h.run({ once: true });
    h.w.snaps['o/r#1'] = snap('o/r#1', { head: 'b'.repeat(40) });
    writeFileSync(h.path, text);
    assert.equal(await h.run({ once: true }), EXIT.CHANGE, JSON.stringify(text));
    assert.deepEqual(h.out, [], 'the present is the baseline, so nothing is reported');
    assert.equal(h.err.length, 1);
    assert.match(h.err[0], new RegExp(`pr-watch: the state file .* is unusable \\(.*\\); starting from a fresh baseline`));
    assert.match(h.err[0], why);
    assert.equal(JSON.parse(readFileSync(h.path, 'utf8')).prs['o/r#1'].head, 'b'.repeat(40), 'and it is saved');
  }
});

test('a state file that cannot be read at all is still a configuration error', async () => {
  const h = harness();
  mkdirSync(h.path, { recursive: true });
  await assert.rejects(h.run({ once: true }), /cannot read the state file/);
});
