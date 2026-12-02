// Stacked PRs are reviewed one after the other: a PR stacked on another PR ticket's PR does nothing until that
// blocker has finished its review loops (handed off, or merged).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, evaluate } from '../lib/decide.js';
import { plan } from '../lib/plan.js';
import { parseState } from '../lib/state.js';
import { FAIL_TEXT, H1, H2, H3, HANDED, config, green, pr, review, snap, stateOf } from './helpers.js';

const next = (s) => decide(s, config);
const state = (d) => parseState(d.state);
const byTicket = (result) => Object.fromEntries(result.decisions.map((d) => [d.ticket, d]));

const HA = H1;
const HA2 = 'd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4';
const HB = H2;
const HC = H3;
const BRANCH_A = 'feat/t-a-first';
const BRANCH_B = 'feat/t-b-second';
const BRANCH_C = 'feat/t-c-third';

// One PR ticket of a stack, as the dispatcher would send it in a plan.
function prTicket(id, { status, state: line, branch, head, base, blockers = [], ...rest }) {
  return snap({
    ticket: { id, status, branch },
    state: line,
    pr: pr({ head, base, branch }),
    blockers,
    ...rest,
  });
}

// The blocker entry for a PR ticket, as the dispatcher reports it.
const blockerOf = (id, label, branch, head, extra = {}) => ({ id, status: label, branch, head, repo: 'service-x', ...extra });

describe('a stacked PR waits for its blocker to finish its review loops', () => {
  // The reproduction: A is in its first loop with a review in flight; B is stacked on A with its PR open.
  const A = (extra = {}) =>
    prTicket('T-A', { status: 'in-review-loop-1', state: stateOf({ cycle: 1, round: 0 }), branch: BRANCH_A, head: HA, base: 'main', inFlight: true, ...extra });
  const B = (label, extra = {}) =>
    prTicket('T-B', {
      status: label,
      state: stateOf({ cycle: 1, round: 0, stack: 'T-A', onto: HA }),
      branch: BRANCH_B,
      head: HB,
      base: BRANCH_A,
      blockers: [blockerOf('T-A', 'in-review-loop-1', BRANCH_A, HA)],
      ...extra,
    });

  test('B is not reviewed while A is in its loops (it was dispatched in parallel before)', () => {
    for (const label of ['in-review-loop-1', 'ready']) {
      const result = plan([A(), B(label)], config);
      const b = byTicket(result)['T-B'];
      assert.deepEqual(result.dispatch, [], label);
      assert.equal(b.action, 'wait', label);
      assert.deepEqual(b.waitingOn, ['T-A'], label);
      assert.equal(b.waitingOnHuman, false, label);
      assert.match(b.reason, /waiting for blocker T-A to finish its review loops/, label);
      assert.equal(b.agent, undefined, label);
      assert.equal(b.stackedOn, 'T-A', label);
    }
  });

  test('a held PR ticket in the loop goes back to ready and keeps its loop state', () => {
    const b = byTicket(plan([A(), B('in-review-loop-1')], config))['T-B'];
    assert.equal(b.setStatus, 'ready');
    assert.deepEqual(b.state, { schemaVersion: 1, cycle: 1, round: 0, stack: 'T-A', onto: HA });
  });

  test('a held PR ticket already at ready writes nothing', () => {
    const b = byTicket(plan([A(), B('ready')], config))['T-B'];
    assert.equal(b.setStatus, null);
    assert.equal(b.state, null);
  });

  test('B moves once A is handed off: its first review on loop 1', () => {
    const handedA = A({ ticket: { id: 'T-A', status: 'needs-human', branch: BRANCH_A }, state: HANDED, inFlight: false });
    const result = plan([handedA, B('ready', { blockers: [blockerOf('T-A', 'needs-human', BRANCH_A, HA)] })], config);
    const b = byTicket(result)['T-B'];
    assert.equal(b.action, 'review');
    assert.equal(b.setStatus, 'in-review-loop-1');
    assert.deepEqual(result.dispatch, ['T-B']);
  });

  test('a restart rebuilds the same decision from the same snapshot', () => {
    for (const label of ['in-review-loop-1', 'ready']) {
      const snapshots = [A(), B(label)];
      assert.deepEqual(plan(snapshots, config), plan(structuredClone(snapshots), config), label);
    }
    // And from what the dispatcher wrote back: ready with the same state line.
    const first = byTicket(plan([A(), B('in-review-loop-1')], config))['T-B'];
    const again = byTicket(plan([A(), B('ready', { state: first.state })], config))['T-B'];
    assert.equal(again.action, 'wait');
    assert.deepEqual(again.waitingOn, first.waitingOn);
    assert.equal(again.reason, first.reason);
    assert.equal(again.setStatus, null);
  });
});

describe('a chain of three: A, B on A, C on B', () => {
  const A = ({ label = 'in-review-loop-1', line = stateOf({ cycle: 1, round: 0 }), head = HA, ...extra } = {}) =>
    prTicket('T-A', { status: label, state: line, branch: BRANCH_A, head, base: 'main', ...extra });
  const B = ({ label = 'ready', line = stateOf({ cycle: 1, round: 0, stack: 'T-A', onto: HA }), aLabel = 'in-review-loop-1', aHead = HA, ...extra } = {}) =>
    prTicket('T-B', { status: label, state: line, branch: BRANCH_B, head: HB, base: BRANCH_A, blockers: [blockerOf('T-A', aLabel, BRANCH_A, aHead)], ...extra });
  const C = ({ label = 'ready', bLabel = 'ready', ...extra } = {}) =>
    prTicket('T-C', {
      status: label,
      state: stateOf({ cycle: 1, round: 0, stack: 'T-B', onto: HB }),
      branch: BRANCH_C,
      head: HC,
      base: BRANCH_B,
      blockers: [blockerOf('T-B', bLabel, BRANCH_B, HB)],
      ...extra,
    });

  test('while A is in its loops, B and C both wait', () => {
    const result = plan([A({ review: review(FAIL_TEXT, HA), completed: 'review' }), B({ status: 'in-review-loop-1' }), C({ bLabel: 'in-review-loop-1' })], config);
    const d = byTicket(result);
    assert.equal(d['T-A'].action, 'fix');
    assert.deepEqual(result.dispatch, ['T-A']);
    assert.deepEqual([d['T-B'].action, d['T-B'].waitingOn], ['wait', ['T-A']]);
    assert.deepEqual([d['T-C'].action, d['T-C'].waitingOn], ['wait', ['T-B']]);
  });

  test('when A hands off, B proceeds and C still waits', () => {
    const result = plan([A({ status: 'needs-human', line: HANDED }), B({ aLabel: 'needs-human' }), C()], config);
    const d = byTicket(result);
    assert.equal(d['T-A'].action, 'handoff');
    assert.equal(d['T-B'].action, 'review');
    assert.equal(d['T-B'].setStatus, 'in-review-loop-1');
    assert.equal(d['T-C'].action, 'wait');
    assert.deepEqual(d['T-C'].waitingOn, ['T-B']);
    assert.deepEqual(result.dispatch, ['T-B']);
  });

  test("when A hands off after its fixes moved its branch, B first merges A's new head, then reviews", () => {
    const result = plan([A({ status: 'needs-human', line: HANDED, head: HA2 }), B({ aLabel: 'needs-human', aHead: HA2 }), C()], config);
    const b = byTicket(result)['T-B'];
    assert.equal(b.action, 'update_base');
    assert.equal(b.base, BRANCH_A);
    assert.equal(b.setStatus, 'in-review-loop-1');
    assert.deepEqual(result.dispatch, ['T-B']);
    const after = plan(
      [
        A({ status: 'needs-human', line: HANDED, head: HA2 }),
        B({ status: 'in-review-loop-1', line: b.state, aLabel: 'needs-human', aHead: HA2, completed: 'update_base', mergedFrom: HA2, inFlight: false }),
        C(),
      ],
      config,
    );
    const b2 = byTicket(after)['T-B'];
    assert.equal(b2.action, 'review');
    assert.equal(state(b2).onto, HA2);
    assert.equal(byTicket(after)['T-C'].action, 'wait');
  });

  test('when B hands off, C proceeds', () => {
    const result = plan([A({ status: 'needs-human', line: HANDED }), B({ status: 'needs-human', line: stateOf({ cycle: 1, round: 1, stack: 'T-A', onto: HA, end: 'handoff' }), aLabel: 'needs-human' }), C({ bLabel: 'needs-human' })], config);
    const d = byTicket(result);
    assert.equal(d['T-B'].action, 'handoff');
    assert.equal(d['T-C'].action, 'review');
    assert.deepEqual(result.dispatch, ['T-C']);
  });

  test('when A merges, B updates from the default branch at once; C still waits on B', () => {
    const result = plan(
      [B({ status: 'in-review-loop-1', blockers: [blockerOf('T-A', 'needs-human', BRANCH_A, HA, { prState: 'merged', status: 'done' })] }), C({ bLabel: 'in-review-loop-1' })],
      config,
    );
    const d = byTicket(result);
    assert.equal(d['T-B'].action, 'update_base');
    assert.equal(d['T-B'].blockerMerged, true);
    assert.equal(d['T-C'].action, 'wait');
  });
});

describe('the hold reuses the build-phase blocker rules', () => {
  const stackBranch = 'feat/t-0-base';
  const blocker = (extra = {}) => ({ id: 'T-0', status: 'in-review-loop-2', handedOff: false, branch: stackBranch, head: H3, repo: 'service-x', ...extra });
  const stacked = (extra = {}) =>
    snap({
      ticket: { status: 'in-review-loop-1' },
      state: stateOf({ cycle: 1, round: 0, stack: 'T-0', onto: H3 }),
      pr: pr({ base: stackBranch }),
      ci: green(),
      ...extra,
    });

  test('a same-repo blocker in its loops: a plain wait', () => {
    const d = next(stacked({ blockers: [blocker()] }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnHuman, false);
    assert.deepEqual(d.waitingOn, ['T-0']);
  });

  test('a blocker that is in another repo does not hold the review of a stacked PR', () => {
    const d = next(stacked({ blockers: [blocker({ repo: 'service-y' })] }));
    assert.notEqual(d.hold, true);
    assert.equal(d.waitingOn, undefined);
  });

  test('a same-repo blocker that is handed off lets the stacked PR go on', () => {
    const d = next(stacked({ state: stateOf({ cycle: 1, round: 0, stack: 'T-0', onto: H3 }), blockers: [blocker({ status: 'needs-human', handedOff: true })] }));
    assert.equal(d.action, 'review');
  });

  test('a blocker at needs-human for a question holds the stacked PR, waiting on a person', () => {
    const d = next(stacked({ blockers: [blocker({ status: 'needs-human', handedOff: false, head: 'e'.repeat(40) })] }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnHuman, true);
    assert.deepEqual(d.waitingOn, ['T-0']);
    assert.match(d.reason, /need a person/);
    assert.equal(d.agent, undefined);
    assert.equal(d.setStatus, 'ready');
  });

  test('a blocker outside the plan, or on a blocking cycle, waits on a person', () => {
    const outside = plan([stacked({ blockers: [blocker()] })], config).decisions[0];
    assert.equal(outside.action, 'wait');
    assert.equal(outside.waitingOnHuman, true);
    assert.match(outside.reason, /not in this feature's plan/);
    const zero = snap({ ticket: { id: 'T-0', status: 'in-review-loop-2' }, pr: pr({ branch: stackBranch, head: H3 }), blockers: [{ id: 'T-1', status: 'in-review-loop-1' }], inFlight: true });
    const cyclic = plan([zero, stacked({ blockers: [blocker()] })], config).decisions[1];
    assert.equal(cyclic.action, 'wait');
    assert.equal(cyclic.waitingOnHuman, true);
    assert.match(cyclic.reason, /cycle/);
  });

  test('a merged blocker is not a hold: the stack upkeep runs', () => {
    const d = next(stacked({ blockers: [blocker({ prState: 'merged', status: 'done' })] }));
    assert.equal(d.action, 'update_base');
    assert.equal(d.blockerMerged, true);
  });

  test('a blocker that closed without merging keeps going to a person', () => {
    const d = next(stacked({ blockers: [blocker({ status: 'closed' })] }));
    assert.equal(d.action, 'needs_human');
  });

  test('a PR that is not stacked is reviewed whatever its blockers are doing', () => {
    const d = next(snap({ ticket: { status: 'in-review-loop-1' }, pr: pr(), blockers: [blocker({ repo: 'service-y' })] }));
    assert.equal(d.action, 'review');
  });

  test('a handed-off stacked PR stays handed off while its blocker goes back into its loops', () => {
    const d = next(stacked({ ticket: { status: 'needs-human' }, state: stateOf({ cycle: 1, round: 1, stack: 'T-0', onto: H3, end: 'handoff' }), blockers: [blocker({ head: 'e'.repeat(40) })] }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.setStatus, null);
  });

  test('a held PR mid-loop keeps its round for when it resumes', () => {
    const d = next(stacked({ ticket: { status: 'in-review-loop-2' }, state: stateOf({ cycle: 1, round: 1, verdict: 'FAIL', reviewed: H1, stack: 'T-0', onto: H3 }), blockers: [blocker()] }));
    assert.equal(d.action, 'wait');
    assert.equal(d.setStatus, 'ready');
    assert.equal(state(d).round, 1);
    assert.equal(state(d).verdict, 'FAIL');
  });

  test('a base update already running when the hold began still records what it merged', () => {
    const d = next(stacked({ pr: pr({ head: H2, base: stackBranch }), blockers: [blocker()], completed: 'update_base', mergedFrom: 'f'.repeat(40) }));
    assert.equal(d.action, 'wait');
    assert.equal(state(d).onto, 'f'.repeat(40));
  });

  test('a build ticket added to a held PR still builds, but the PR is not reviewed until the blocker is done', () => {
    const bt = (id, extra = {}) => ({ id, branch: `feat/${id.toLowerCase()}-part`, status: 'draft', ...extra });
    const building = next(stacked({ buildTickets: [bt('T-11')], blockers: [blocker()] }));
    assert.equal(building.builds[0].action, 'build');
    const built = next(stacked({ buildTickets: [bt('T-11', { status: 'built', state: { redo: 0, built: H1 } })], blockers: [blocker()] }));
    assert.equal(built.action, 'wait');
    assert.deepEqual(built.waitingOn, ['T-0']);
  });
});

describe('an open stacked PR with no loop state', () => {
  const stackBranch = 'feat/t-0-base';
  const blocker = (extra = {}) => ({ id: 'T-0', status: 'in-review-loop-1', handedOff: false, branch: stackBranch, head: H3, repo: 'service-x', ...extra });

  test("asks a person about the base; once he keeps it, records the stack and waits for the blocker", () => {
    const asked = next(snap({ ticket: { status: 'ready' }, state: null, pr: pr({ base: stackBranch }), blockers: [blocker()] }));
    assert.equal(asked.action, 'needs_human');
    assert.match(asked.question, /no blocker it is stacked on/);

    const answered = next(snap({ ticket: { status: 'needs-human' }, state: asked.state, pr: pr({ base: stackBranch }), blockers: [blocker()], answer: 'keep that base' }));
    assert.equal(answered.action, 'wait');
    assert.equal(answered.answerConsumed, true);
    assert.equal(answered.setStatus, 'ready');
    assert.equal(answered.agent, undefined);
    assert.deepEqual(answered.waitingOn, ['T-0']);
    assert.equal(state(answered).stack, 'T-0');
    assert.equal(state(answered).onto, H3);
    assert.ok(state(answered).answered);
    assert.equal(state(answered).resume, null);

    const later = next(snap({ ticket: { status: 'ready' }, state: answered.state, pr: pr({ base: stackBranch }), blockers: [blocker({ status: 'in-review-loop-3' })] }));
    assert.equal(later.action, 'wait');
    assert.equal(later.state, null);

    const done = next(snap({ ticket: { status: 'ready' }, state: answered.state, pr: pr({ base: stackBranch }), blockers: [blocker({ status: 'needs-human', handedOff: true })] }));
    assert.equal(done.action, 'review');
    assert.equal(done.setStatus, 'in-review-loop-1');
    assert.equal(done.answerInBody, true);
  });

  test('evaluate gives the same answer twice for the same snapshot', () => {
    const s = snap({ ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 2, round: 0, stack: 'T-0', onto: H3 }), pr: pr({ base: stackBranch }), blockers: [blocker()] });
    assert.deepEqual(evaluate(s, config), evaluate(structuredClone(s), config));
  });
});
