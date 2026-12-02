// The review rule, on the shipped config: at most three fix passes, and a clean review stops the loop early.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.js';
import { decide } from '../lib/decide.js';
import { parseState } from '../lib/state.js';
import { FAIL_TEXT, H1, H2, H3, PASS_CLEAN, PASS_TEXT, green, pr, review, snap, stateOf } from './helpers.js';

const config = loadConfig();
const H4 = 'd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4';

// The dispatcher's side of a run: the PR ticket's status and state follow each decision.
function run(label = 'in-review-loop-1', start = stateOf({ cycle: 1, round: 0 })) {
  const cur = { label, note: start, actions: [] };
  const go = (extra) => {
    const d = decide(snap({ ticket: { status: cur.label }, state: cur.note, ...extra }), config);
    if (d.setStatus) cur.label = d.setStatus;
    if (d.state) cur.note = d.state;
    cur.actions.push(d.action);
    return d;
  };
  const reviewed = (text, head) => go({ pr: pr({ head }), review: review(text, head), completed: 'review', ci: green(head) });
  const fixed = (head) => go({ pr: pr({ head }), completed: 'fix', ci: green(head) });
  return { cur, reviewed, fixed };
}

describe('the shipped config', () => {
  test('has no floor and a cap of three fix passes', () => {
    assert.equal(config.minRounds, undefined);
    assert.equal(config.maxRounds, 3);
  });
});

describe('stop early when a review is clean', () => {
  test('a clean first review hands off with no fix pass and no second review', () => {
    const r = run();
    const d = r.reviewed(PASS_CLEAN, H1);
    assert.equal(d.action, 'handoff');
    assert.equal(d.setStatus, 'needs-human');
    assert.equal(d.round, 0);
    assert.deepEqual(r.cur.actions, ['handoff']);
  });

  test('a clean review after one fix stops there: round 1, two reviews, one fix', () => {
    const r = run();
    assert.equal(r.reviewed(FAIL_TEXT, H1).action, 'fix');
    assert.equal(r.fixed(H2).action, 'review');
    const d = r.reviewed(PASS_CLEAN, H2);
    assert.equal(d.action, 'handoff');
    assert.equal(d.round, 1);
    assert.deepEqual(r.cur.actions, ['fix', 'review', 'handoff']);
  });

  test('a PASS with nits gets the one uncharged nit pass, then hands off without another review', () => {
    const r = run();
    const nit = r.reviewed(PASS_TEXT, H1);
    assert.equal(nit.action, 'fix');
    assert.equal(nit.nitPass, true);
    assert.equal(nit.round, 0, 'the nit pass charges nothing');
    assert.equal(r.fixed(H2).action, 'handoff');
    assert.deepEqual(r.cur.actions, ['fix', 'handoff']);
  });
});

describe('never more than three fix passes', () => {
  test('three failing reviews get three fix passes; the fourth failing review goes to a person at the cap', () => {
    const r = run();
    const heads = [H1, H2, H3, H4];
    for (let i = 0; i < 3; i += 1) {
      const fix = r.reviewed(FAIL_TEXT, heads[i]);
      assert.equal(fix.action, 'fix', `review ${i + 1} sends a fix`);
      assert.equal(fix.round, i + 1);
      assert.equal(r.fixed(heads[i + 1]).action, 'review');
    }
    assert.equal(r.cur.label, 'in-review-loop-3', 'the final check review stays on loop 3');
    const capped = r.reviewed(FAIL_TEXT, H4);
    assert.equal(capped.action, 'needs_human');
    assert.match(capped.reason, /round cap \(3\) reached/);
    assert.equal(parseState(capped.state).round, 3);
    assert.deepEqual(r.cur.actions, ['fix', 'review', 'fix', 'review', 'fix', 'review', 'needs_human']);
  });

  test('a clean final check review after the third fix hands off', () => {
    const r = run('in-review-loop-3', stateOf({ cycle: 1, round: 3 }));
    assert.equal(r.reviewed(PASS_CLEAN, H1).action, 'handoff');
  });
});
