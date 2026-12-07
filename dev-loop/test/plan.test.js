import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findCycles, plan } from '../lib/plan.js';
import { FAIL_TEXT, H1, H2, HANDED, NOW_S, config, green, stateOf, pr, review, snap } from './helpers.js';

const ticket = (id, extra = {}) => {
  const { ticket: t, ...rest } = extra;
  return snap({ ticket: { id, ...t }, ...rest });
};

test('dispatches at most maxParallel subagents', () => {
  const result = plan({ tickets: ['A', 'B', 'C', 'D'].map((id) => ticket(id)) }, config);
  assert.deepEqual(result.dispatch, ['A', 'B', 'C']);
  assert.equal(result.done, false);
});

test('queued agent decisions keep their status and state', () => {
  const result = plan({ tickets: ['A', 'B', 'C', 'D'].map((id) => ticket(id)) }, config);
  const queued = result.decisions[3];
  assert.equal(queued.action, 'build');
  assert.equal(queued.queued, true);
  assert.equal(queued.setStatus, null);
  assert.equal(queued.state, null);
  assert.equal(result.decisions[0].setStatus, 'building');
  assert.equal(result.decisions[0].queued, undefined);
});

test('a queued fix keeps the recorded review but not the round bump', () => {
  const busy = ['A', 'B', 'C'].map((id) => ticket(id, { inFlight: true }));
  const failing = ticket('D', { ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 1, round: 0, bad: 0 }), pr: pr(), review: review(FAIL_TEXT), completed: 'review' });
  const d = plan([...busy, failing], config).decisions[3];
  assert.equal(d.action, 'fix');
  assert.equal(d.queued, true);
  assert.equal(d.setStatus, null);
  assert.deepEqual(d.state, { schemaVersion: 1, cycle: 1, round: 0, verdict: 'FAIL', reviewed: H1 });
});

test('in-flight tickets use up slots and are not re-dispatched', () => {
  const tickets = [ticket('A', { inFlight: true }), ticket('B', { inFlight: true }), ticket('C'), ticket('D')];
  const result = plan(tickets, config);
  assert.equal(result.inFlight, 2);
  assert.deepEqual(result.dispatch, ['C']);
  assert.equal(result.decisions[0].action, 'wait');
});

test('reviews, fixes and base updates go before new builds', () => {
  const tickets = [
    ticket('A'),
    ticket('B'),
    ticket('C', { ticket: { status: 'building' }, pr: pr() }),
    ticket('D', { ticket: { status: 'in-review-loop-1' }, state: stateOf({ reviewed: H1, verdict: 'FAIL', round: 1 }), pr: pr({ head: H2 }) }),
  ];
  assert.deepEqual(plan(tickets, config).dispatch, ['C', 'D', 'A']);
});

test('label-only decisions are never dispatched', () => {
  const tickets = [ticket('A', { ticket: { status: 'draft' } }), ticket('B', { ticket: { status: 'in-review-loop-1' }, state: stateOf({ verdict: 'PASS', reviewed: H1 }), pr: pr(), ci: green() })];
  const result = plan(tickets, config);
  assert.deepEqual(result.dispatch, []);
  assert.deepEqual(result.decisions.map((d) => d.action), ['skip', 'handoff']);
  assert.equal(result.done, true);
});

test('done when nothing is dispatched and nothing is in flight', () => {
  const tickets = [
    ticket('A', { ticket: { status: 'needs-human' }, pr: pr() }),
    ticket('B', { blockers: [{ id: 'A', status: 'needs-human' }] }),
    ticket('C', { ticket: { status: 'needs-human' }, state: HANDED, pr: pr() }),
  ];
  assert.equal(plan(tickets, config).done, true);
});

test('rerun_ci is for the dispatcher, not a subagent: never dispatched or queued, and its PR is in plan.watch', () => {
  const failing = ticket('A', { ticket: { status: 'in-review-loop-1' }, state: stateOf({ verdict: 'PASS', reviewed: H1 }), pr: pr(), ci: { status: 'failure', head: H1, logsReadable: true } });
  const result = plan([failing], { ...config, ciRerun: true });
  assert.equal(result.decisions[0].action, 'rerun_ci');
  assert.equal(result.decisions[0].queued, undefined);
  assert.deepEqual(result.dispatch, []);
  assert.deepEqual(result.watch, ['A']);
  assert.equal(result.done, true);
});

test('CI waits end the tick and are listed in plan.watch', () => {
  const pending = ticket('A', { ticket: { status: 'in-review-loop-1' }, state: stateOf({ verdict: 'PASS', reviewed: H1 }), pr: pr(), ci: { status: 'pending', head: H1 } });
  const waiting = ticket('B', { blockers: [{ id: 'A', status: 'in-review-loop-1' }] });
  const result = plan([pending, waiting], config);
  assert.equal(result.done, true);
  assert.deepEqual(result.watch, ['A']);
  assert.equal(result.decisions[1].waitingOnHuman, false);
});

test('not done while a subagent is in flight; a retarget waits on a person and does not hold the plan open', () => {
  assert.equal(plan([ticket('A', { inFlight: true })], config).done, false);
  const body = stateOf({ verdict: 'PASS', reviewed: H1, stack: 'T-0', onto: H2 });
  const retarget = ticket('A', {
    ticket: { status: 'in-review-loop-1' },
    state: body, pr: pr({ base: 'main' }),
    blockers: [{ id: 'T-0', status: 'needs-human', handedOff: true, branch: 'b0', head: H2, repo: 'service-x' }],
    ci: green(),
  });
  const zero = ticket('T-0', { ticket: { status: 'needs-human' }, state: HANDED, pr: pr({ draft: false }) });
  const result = plan([zero, retarget], config);
  assert.equal(result.decisions[1].action, 'retarget');
  assert.equal(result.decisions[1].setStatus, 'needs-human');
  assert.deepEqual(result.dispatch, []);
  assert.equal(result.done, true);
  assert.deepEqual(result.watch, ['A']);
});

test('inFlight: false overrides a stale dispatch stamp so the ticket is re-dispatched', () => {
  const stamped = ticket('A', { ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 1, round: 0, run: 'review', at: NOW_S - 300 }), pr: pr(), inFlight: false });
  const result = plan([stamped], config);
  assert.equal(result.inFlight, 0);
  assert.equal(result.decisions[0].action, 'review');
  assert.deepEqual(result.dispatch, ['A']);
});

test('a queued resume does not consume a person\'s answer', () => {
  const busy = ['A', 'B', 'C'].map((id) => ticket(id, { inFlight: true }));
  const parked = ticket('D', { ticket: { status: 'needs-human' }, state: stateOf({ cycle: 1, round: 3, verdict: 'FAIL', reviewed: H1, resume: 'fix' }), pr: pr(), answer: 'do X' });
  const d = plan([...busy, parked], config).decisions[3];
  assert.equal(d.action, 'fix');
  assert.equal(d.queued, true);
  assert.equal(d.answerConsumed, undefined);
  assert.equal(d.state, null);
});

test("a blocker outside this feature's plan waits on a person", () => {
  const result = plan([ticket('A', { blockers: [{ id: 'OTHER-9', status: 'in-review-loop-1' }] })], config);
  assert.equal(result.decisions[0].action, 'wait');
  assert.equal(result.decisions[0].waitingOnHuman, true);
  assert.match(result.decisions[0].reason, /not in this feature's plan/);
  assert.equal(result.done, true);
});

test('a merged blocker outside the plan does not matter', () => {
  const result = plan([ticket('A', { blockers: [{ id: 'OTHER-9', status: 'done', prState: 'merged' }] })], config);
  assert.equal(result.decisions[0].action, 'build');
});

test('a blocker outside the plan that closed without merging goes to a person', () => {
  const result = plan([ticket('A', { blockers: [{ id: 'OTHER-9', status: 'done' }] })], config);
  assert.equal(result.decisions[0].action, 'needs_human');
  assert.match(result.decisions[0].question, /OTHER-9/);
});

test('blocking cycles wait on a person', () => {
  const tickets = [ticket('A', { blockers: [{ id: 'B' }] }), ticket('B', { blockers: [{ id: 'A' }] }), ticket('C', { blockers: [{ id: 'A' }] })];
  const result = plan(tickets, config);
  assert.deepEqual(result.decisions.map((d) => [d.action, d.waitingOnHuman]), [['wait', true], ['wait', true], ['wait', true]]);
  assert.match(result.decisions[0].reason, /cycle/);
  assert.equal(result.done, true);
});

test('findCycles finds only tickets on a cycle', () => {
  const cyclic = findCycles([
    ticket('A', { blockers: [{ id: 'B' }] }),
    ticket('B', { blockers: [{ id: 'C' }] }),
    ticket('C', { blockers: [{ id: 'A' }] }),
    ticket('D', { blockers: [{ id: 'A' }] }),
    ticket('E', { blockers: [{ id: 'E' }] }),
    ticket('F', { blockers: [{ id: 'G', status: 'done' }] }),
    ticket('G', { blockers: [{ id: 'F' }] }),
  ]);
  assert.deepEqual([...cyclic].sort(), ['A', 'B', 'C', 'E']);
});

test('plan-level now applies to every ticket', () => {
  const body = stateOf({ verdict: 'PASS', reviewed: H1 });
  const t = ticket('A', { ticket: { status: 'in-review-loop-1' }, state: body, pr: pr({ pushedAt: '2026-11-05T11:55:00Z' }), ci: { status: 'none' }, now: undefined });
  assert.equal(plan({ now: '2026-11-05T12:00:00Z', tickets: [t] }, config).decisions[0].action, 'wait');
  assert.equal(plan({ now: '2026-11-05T13:00:00Z', tickets: [t] }, config).decisions[0].action, 'handoff');
});

test('rejects input that is not a ticket list', () => {
  assert.throws(() => plan({}, config), /array/);
});

test('a ticket whose state line shows a recent dispatch counts as in flight and uses a slot', () => {
  const stamped = ticket('A', { ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 1, round: 0, bad: 0, at: NOW_S - 300 }), pr: pr() });
  const result = plan([stamped, ticket('B'), ticket('C'), ticket('D')], config);
  assert.equal(result.inFlight, 1);
  assert.equal(result.decisions[0].inFlight, true);
  assert.deepEqual(result.dispatch, ['B', 'C']);
  assert.equal(result.done, false);
});

test("a queued fix keeps a person's pending answer in its state until it is really dispatched", () => {
  const busy = ['A', 'B', 'C'].map((id) => ticket(id, { inFlight: true }));
  const failing = ticket('D', { ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 2, round: 0, bad: 0, ans: 1 }), pr: pr(), review: review(FAIL_TEXT), completed: 'review' });
  const d = plan([...busy, failing], config).decisions[3];
  assert.equal(d.queued, true);
  assert.equal(d.answerInBody, true);
  assert.equal(d.state.ans, 1);
  assert.equal(d.state.at, undefined);
});

test('a draft ticket waiting for an open PR is in plan.watch with the PR; the plan is done', () => {
  const waiting = ticket('A', { ticket: { status: 'draft' }, waitsFor: { value: 'acme/lib#12', pr: 'acme/lib#12', state: 'open' } });
  const result = plan([waiting], config);
  assert.deepEqual(result.watch, ['A']);
  assert.equal(result.decisions[0].waitsFor, 'acme/lib#12');
  assert.deepEqual(result.dispatch, []);
  assert.equal(result.done, true);
  assert.deepEqual(result.problems, []);
});

test('a ticket promoted because its waited-for PR merged holds the plan open so the next plan builds it', () => {
  const merged = ticket('A', { ticket: { status: 'draft' }, waitsFor: { value: 'acme/lib#12', pr: 'acme/lib#12', state: 'merged' } });
  const result = plan([merged], config);
  assert.equal(result.decisions[0].setStatus, 'ready');
  assert.deepEqual(result.watch, []);
  assert.equal(result.done, false);
});

test('a closed waited-for PR goes to a person, and a bad line is in plan.problems', () => {
  const closed = ticket('A', { ticket: { status: 'draft' }, waitsFor: { value: 'acme/lib#12', pr: 'acme/lib#12', state: 'closed' } });
  const bad = ticket('B', { ticket: { status: 'draft' }, waitsFor: { value: 'nope', pr: null, state: null } });
  const result = plan([closed, bad], config);
  assert.equal(result.decisions[0].action, 'needs_human');
  assert.deepEqual(result.watch, []);
  assert.deepEqual(result.problems.map((p) => [p.ticket, p.line]), [['B', 'Waits for: nope']]);
});

test('a hand-built snapshot with the PR URL in pr is watched under the owner/repo#N form', () => {
  const url = 'https://github.com/acme/lib/pull/12';
  const result = plan([ticket('A', { ticket: { status: 'draft' }, waitsFor: { value: url, pr: url, state: 'open' } })], config);
  assert.equal(result.decisions[0].waitsFor, 'acme/lib#12');
  assert.deepEqual(result.watch, ['A']);
});

test('tickets without the line plan exactly as before', () => {
  const draft = ticket('A', { ticket: { status: 'draft' } });
  const result = plan([draft], config);
  assert.deepEqual([result.watch, result.problems, result.done], [[], [], true]);
});
