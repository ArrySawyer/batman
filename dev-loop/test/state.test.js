import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOOP_STATUSES, loopStatus } from '../lib/constants.js';
import {
  SCHEMA_VERSION,
  fingerprint,
  freshBuildState,
  freshState,
  parseBuildState,
  parseState,
  serializeBuildState,
  serializeState,
} from '../lib/state.js';

const EVERY_FIELD = {
  cycle: 2, round: 3, verdict: 'FAIL', reviewed: 'abc1234', bad: 1, resume: 'fix', stack: 'T-9', onto: 'def5678', up: 'fed8765', rt: 'main',
  asked: 'q1', answered: 'q0', ar: 'r1', base: 'feature/x', end: 'handoff', reason: 'ready to merge', run: 'fix', redo: 1, at: 1793880000,
  ciw: 1793870000, ans: 1, np: 2, rr: 'abc1234', fb: 2,
};

test('the schema version is 1, and every write carries it', () => {
  assert.equal(SCHEMA_VERSION, 1);
  assert.equal(serializeState({}).schemaVersion, 1);
  assert.equal(serializeBuildState({}).schemaVersion, 1);
});

test("writes a fresh PR ticket's state: schemaVersion, cycle and round only", () => {
  assert.deepEqual(serializeState({}), { schemaVersion: 1, cycle: 1, round: 0 });
});

test('writes and reads every field, and a write is plain JSON', () => {
  const written = serializeState(EVERY_FIELD);
  assert.deepEqual(written, { schemaVersion: 1, ...EVERY_FIELD });
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(written))), EVERY_FIELD);
});

test('a round trip is stable: write, read, write gives the same object', () => {
  const once = serializeState(EVERY_FIELD);
  assert.deepEqual(serializeState(parseState(once)), once);
  const build = serializeBuildState({ redo: 1, at: 1793880000, asked: 'q1', answered: 'q0', built: 'abc1234', end: 'skip', reason: 'dropped' });
  assert.deepEqual(serializeBuildState(parseBuildState(build)), build);
});

test('the feedback fix count is written only when set, and defaults to 0', () => {
  assert.deepEqual(serializeState({ fb: 0 }), { schemaVersion: 1, cycle: 1, round: 0 });
  assert.deepEqual(serializeState({ fb: 3 }), { schemaVersion: 1, cycle: 1, round: 0, fb: 3 });
  assert.equal(parseState({ cycle: 1, round: 0, fb: 3 }).fb, 3);
  assert.equal(parseState({ cycle: 1, round: 0, fb: -1 }).fb, 0);
  assert.equal(parseState({ cycle: 1, round: 0 }).fb, 0);
});

test('returns null when there is no state', () => {
  assert.equal(parseState(null), null);
  assert.equal(parseState(undefined), null);
  assert.equal(parseBuildState(undefined), null);
});

test('refuses state that is not an object', () => {
  for (const bad of ['dev-loop-state: cycle=1 round=0', 7, [], true]) {
    assert.throws(() => parseState(bad), /state must be an object/, String(bad));
  }
  assert.throws(() => serializeState('x'), /must be an object/);
});

test('a file with no schemaVersion reads as version 1, and a newer one is refused rather than half read', () => {
  assert.deepEqual(parseState({ cycle: 2, round: 1 }), { ...freshState(), cycle: 2, round: 1 });
  assert.deepEqual(parseState({ schemaVersion: 1, cycle: 2, round: 1 }), { ...freshState(), cycle: 2, round: 1 });
  assert.throws(() => parseState({ schemaVersion: 2, cycle: 1 }), /schemaVersion 2 is newer than this dev-loop understands \(1\)/);
  assert.throws(() => parseBuildState({ schemaVersion: 2, redo: 0 }), /newer than this dev-loop understands/);
  for (const bad of [0, -1, 1.5, '1']) assert.throws(() => parseState({ schemaVersion: bad }), /schemaVersion must be a positive integer/, String(bad));
});

test('the old dev-loop-state line is not read: a snapshot that still carries one has no state', () => {
  assert.throws(() => parseState('dev-loop-state: cycle=2 round=1'), /must be an object/);
});

test('ignores junk values and unknown keys, and does not write them back', () => {
  assert.deepEqual(parseState({ cycle: 0, round: '-2', verdict: 'MAYBE', resume: 'deploy', run: 'deploy', foo: 'bar', stack: '-', end: 'bogus' }), freshState());
  assert.deepEqual(serializeState(parseState({ cycle: 2, round: 1, future: 'x', builds: { a: {} } })), { schemaVersion: 1, cycle: 2, round: 1 });
});

test('a short state still parses', () => {
  assert.deepEqual(parseState({ cycle: 2, round: 1, redo: 1, asked: 'q1' }), { ...freshState(), cycle: 2, round: 1, redo: 1, asked: 'q1' });
});

test('the reason is one trimmed line of text, cut at 300 characters', () => {
  assert.equal(parseState({ reason: '  needs a call  ' }).reason, 'needs a call');
  assert.equal(parseState({ reason: 'x'.repeat(400) }).reason.length, 300);
  assert.equal(parseState({ reason: '   ' }).reason, null);
  assert.equal(parseState({ reason: 5 }).reason, null);
});

test('fingerprint is short, stable and ignores surrounding whitespace', () => {
  assert.equal(fingerprint(' Which table? '), fingerprint('Which table?'));
  assert.notEqual(fingerprint('a'), fingerprint('b'));
  assert.match(fingerprint('a'), /^[0-9a-f]{10}$/);
});

test('loop statuses: a fix shows its own round, a review or base update the next loop, capped at loop 3', () => {
  assert.deepEqual(LOOP_STATUSES, ['in-review-loop-1', 'in-review-loop-2', 'in-review-loop-3']);
  assert.deepEqual(
    [['review', 0], ['fix', 1], ['review', 1], ['fix', 2], ['review', 2], ['fix', 3], ['review', 3], ['update_base', 0], ['wait', 1]].map(([a, r]) => loopStatus(a, r)),
    ['in-review-loop-1', 'in-review-loop-1', 'in-review-loop-2', 'in-review-loop-2', 'in-review-loop-3', 'in-review-loop-3', 'in-review-loop-3', 'in-review-loop-1', 'in-review-loop-2'],
  );
});

test("writes and reads a build ticket's state", () => {
  assert.deepEqual(serializeBuildState({}), { schemaVersion: 1, redo: 0 });
  const written = serializeBuildState({ redo: 1, at: 1793880000, asked: 'q1', answered: 'q0', built: 'abc1234', end: 'skip' });
  assert.deepEqual(written, { schemaVersion: 1, redo: 1, at: 1793880000, asked: 'q1', answered: 'q0', built: 'abc1234', end: 'skip' });
  assert.deepEqual(parseBuildState(written), { redo: 1, at: 1793880000, asked: 'q1', answered: 'q0', built: 'abc1234', end: 'skip', reason: null });
  assert.deepEqual(parseBuildState({ redo: 'x', end: 'handoff' }), freshBuildState());
});

test('np (the nit pass) is written like the other counts', () => {
  const written = serializeState({ cycle: 1, round: 2, verdict: 'PASS', reviewed: 'abc1234', np: 1, run: 'fix', at: 1793880000 });
  assert.deepEqual(written, { schemaVersion: 1, cycle: 1, round: 2, verdict: 'PASS', reviewed: 'abc1234', run: 'fix', at: 1793880000, np: 1 });
  assert.equal(parseState(written).np, 1);
});
