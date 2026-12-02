import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../lib/decide.js';
import { parseBuildState, parseState } from '../lib/state.js';
import { plan } from '../lib/plan.js';
import { BRANCH, FAIL_TEXT, H1, H2, H3, HANDED, NOW_S, config, stateOf, pr, review, snap } from './helpers.js';

const next = (s) => decide(s, config);
const state = (d) => parseState(d.state);
const note = (d) => parseBuildState(d.state);
const byId = (d) => Object.fromEntries(d.builds.map((b) => [b.ticket, b]));
const bt = (id, extra = {}) => ({ id, branch: `feat/${id.toLowerCase()}-part`, status: 'draft', ...extra });
const built = (id, extra = {}) => bt(id, { status: 'built', state: { redo: 0, built: H1 }, ...extra });
const building = (id, extra = {}) => bt(id, { status: 'building', state: { redo: 0, at: NOW_S - 120 }, ...extra });
const paused = (id, extra = {}) => bt(id, { status: 'needs-human', state: { redo: 0, asked: 'abc1234567' }, ...extra });
const prTicket = (buildTickets, extra = {}) => snap({ buildTickets, ...extra });
const BT_PATH = '/home/harry/code/monorepo/.wt/service-x-T-11';

describe('a PR ticket with build tickets', () => {
  test('dispatches every ready build ticket in parallel; a build ticket waits for the one it is blocked by', () => {
    const d = next(prTicket([bt('T-11'), bt('T-12'), bt('T-13', { blockedBy: ['T-11'] })]));
    assert.equal(d.kind, 'pr');
    assert.equal(d.action, 'wait');
    assert.equal(d.setStatus, 'building');
    assert.deepEqual(d.waitingOn, ['T-11', 'T-12', 'T-13']);
    assert.equal(d.openPr, undefined);
    assert.equal(d.agent, undefined);
    const b = byId(d);
    for (const id of ['T-11', 'T-12']) {
      assert.equal(b[id].kind, 'build');
      assert.equal(b[id].prTicket, 'T-1');
      assert.equal(b[id].action, 'build');
      assert.equal(b[id].setStatus, 'building');
      assert.deepEqual(b[id].agent, config.builder);
      assert.equal(b[id].branch, `feat/${id.toLowerCase()}-part`);
      assert.equal(b[id].prBranch, BRANCH);
      assert.equal(b[id].base, 'main');
      assert.deepEqual(b[id].state, { schemaVersion: 1, redo: 0, at: NOW_S });
    }
    assert.equal(b['T-13'].action, 'wait');
    assert.deepEqual(b['T-13'].waitingOn, ['T-11']);
    assert.equal(b['T-13'].waitingOnHuman, false);
    assert.equal(b['T-13'].setStatus, null);
    assert.equal(b['T-13'].state, null);
  });

  test('a returned builder that pushed makes its build ticket built, frees its dependants and opens the draft PR', () => {
    const d = next(prTicket([building('T-11', { completed: 'build', pushed: H2, inFlight: false }), building('T-12', { inFlight: true }), bt('T-13', { blockedBy: ['T-11'] })], { ticket: { status: 'building' } }));
    const b = byId(d);
    assert.equal(b['T-11'].action, 'built');
    assert.equal(b['T-11'].setStatus, 'built');
    assert.equal(note(b['T-11']).built, H2);
    assert.equal(b['T-12'].action, 'wait');
    assert.equal(b['T-12'].inFlight, true);
    assert.equal(b['T-13'].action, 'build');
    assert.equal(d.action, 'wait');
    assert.equal(d.setStatus, null);
    assert.deepEqual(d.openPr, { base: 'main', branch: BRANCH, stackedOn: null });
    assert.deepEqual(d.state, { schemaVersion: 1, cycle: 1, round: 0 });
  });

  test('every build ticket built: review the whole PR against the PR ticket and all its build tickets', () => {
    const d = next(prTicket([built('T-11'), built('T-12'), built('T-13'), bt('T-14', { status: 'closed' })], { ticket: { status: 'building' }, pr: pr() }));
    assert.equal(d.action, 'review');
    assert.equal(d.setStatus, 'in-review-loop-1');
    assert.deepEqual(d.agent, config.reviewer);
    assert.deepEqual(d.buildTickets, ['T-11', 'T-12', 'T-13']);
    assert.deepEqual(d.builds.map((b) => b.action), ['built', 'built', 'built', 'skip']);
    assert.equal(d.openPr, undefined);
  });

  test('every build ticket built but the PR not yet open: open it, review next tick', () => {
    const d = next(prTicket([built('T-11')], { ticket: { status: 'building' } }));
    assert.equal(d.action, 'wait');
    assert.deepEqual(d.openPr, { base: 'main', branch: BRANCH, stackedOn: null });
  });

  test('a fix on the PR lists the build tickets too, and the round cap is per PR', () => {
    const d = next(prTicket([built('T-11'), built('T-12')], { ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 1, round: 2 }), pr: pr(), review: review(FAIL_TEXT), completed: 'review' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.round, 3);
    assert.deepEqual(d.buildTickets, ['T-11', 'T-12']);
    assert.deepEqual(d.agent, config.fixer);
    const capped = next(prTicket([built('T-11'), built('T-12')], { ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 1, round: 3 }), pr: pr(), review: review(FAIL_TEXT), completed: 'review' }));
    assert.equal(capped.action, 'needs_human');
    assert.equal(capped.setStatus, 'needs-human');
    assert.match(capped.state.reason, /^round cap \(3\) reached/);
  });

  test('hand-off sets the PR ticket to needs-human with end=handoff and a reason line', () => {
    const d = next(prTicket([built('T-11')], { ticket: { status: 'in-review-loop-1' }, state: stateOf({ verdict: 'PASS', reviewed: H1 }), pr: pr(), ci: { status: 'success', head: H1 } }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.setStatus, 'needs-human');
    assert.equal(state(d).end, 'handoff');
    assert.equal(d.state.end, 'handoff');
    assert.equal(d.state.reason, 'ready to merge, review passed, CI green');
    const later = next(prTicket([built('T-11')], { ticket: { status: 'needs-human', state: d.state }, state: d.state, pr: pr({ draft: false }) }));
    assert.equal(later.action, 'handoff');
    assert.equal(later.setStatus, null);
    assert.equal(later.state.reason, d.state.reason, 'the reason stays in the state; nothing new to say');
  });

  test('a build ticket added to a PR under review sends the PR back to building', () => {
    const d = next(prTicket([built('T-11'), bt('T-12')], { ticket: { status: 'in-review-loop-1' }, state: stateOf({ verdict: 'PASS', reviewed: H1 }), pr: pr() }));
    assert.equal(d.action, 'wait');
    assert.equal(d.setStatus, 'building');
    assert.equal(byId(d)['T-12'].action, 'build');
    assert.equal(byId(d)['T-12'].base, 'main');
  });

  test('a build ticket added after hand-off asks a person instead of reopening a PR he may be merging', () => {
    const handedOff = { status: 'needs-human' };
    const d = next(prTicket([built('T-11'), bt('T-12'), bt('T-13', { status: 'closed' })], { ticket: handedOff, state: HANDED, pr: pr({ draft: false }) }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, null);
    assert.equal(d.askHuman, true);
    assert.equal(d.state.reason, 'build ticket T-12 was added after hand-off');
    assert.match(d.question, /T-12/);
    assert.equal(state(d).end, null);
    assert.equal(byId(d)['T-12'].action, 'wait');
    assert.equal(byId(d)['T-12'].setStatus, null);
    const asked = { ticket: { ...handedOff, state: d.state }, state: d.state, pr: pr({ draft: false }) };
    const quiet = next(prTicket([built('T-11'), bt('T-12')], asked));
    assert.equal(quiet.action, 'needs_human');
    assert.equal(quiet.askHuman, false);
    assert.equal(byId(quiet)['T-12'].action, 'wait');
    const back = next(prTicket([built('T-11'), bt('T-12')], { ...asked, answer: 'build it in' }));
    assert.equal(back.action, 'wait');
    assert.equal(back.setStatus, 'building');
    assert.equal(back.answerConsumed, true);
    assert.equal(byId(back)['T-12'].action, 'build');
  });

  test('a PR ticket that is its own build ticket builds as before', () => {
    const d = next(snap());
    assert.equal(d.action, 'build');
    assert.equal(d.builds, undefined);
  });
});

describe('needs-human with build tickets', () => {
  test("a builder's question parks only its build ticket; the PR ticket keeps building while another can move", () => {
    const d = next(prTicket([building('T-11', { completed: 'build', question: 'Which table?', inFlight: false }), building('T-12', { inFlight: true })], { ticket: { status: 'building' } }));
    const b = byId(d);
    assert.equal(b['T-11'].action, 'needs_human');
    assert.equal(b['T-11'].setStatus, 'needs-human');
    assert.equal(b['T-11'].askHuman, true);
    assert.equal(b['T-11'].question, 'Which table?');
    assert.equal(b['T-11'].state.reason, 'its builder is blocked on a question');
    assert.ok(note(b['T-11']).asked);
    assert.equal(d.action, 'wait');
    assert.equal(d.setStatus, null);
  });

  test('the PR ticket goes to needs-human only when every remaining build ticket is stuck, without asking again', () => {
    const d = next(prTicket([paused('T-11'), bt('T-12', { blockedBy: ['T-11'] }), built('T-13')], { ticket: { status: 'building' } }));
    const b = byId(d);
    assert.equal(b['T-11'].action, 'needs_human');
    assert.equal(b['T-11'].askHuman, false);
    assert.equal(b['T-12'].action, 'wait');
    assert.equal(b['T-12'].waitingOnHuman, true);
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, 'needs-human');
    assert.equal(d.askHuman, false);
    assert.equal(d.state.reason, 'every remaining build ticket needs a person: T-11, T-12');
    assert.equal(state(d).resume, 'build');
    assert.deepEqual(d.openPr, { base: 'main', branch: BRANCH, stackedOn: null });
  });

  test("a person's answer on the build ticket resumes it, and the PR ticket goes back to building", () => {
    const stuckNote = { cycle: 1, round: 0, redo: 0 };
    const d = next(prTicket([paused('T-11', { answer: 'Use the users table' }), bt('T-12', { blockedBy: ['T-11'] })], { ticket: { status: 'needs-human', state: stuckNote } }));
    const b = byId(d);
    assert.equal(b['T-11'].action, 'build');
    assert.equal(b['T-11'].setStatus, 'building');
    assert.equal(b['T-11'].answer, 'Use the users table');
    assert.equal(b['T-11'].answerConsumed, true);
    assert.equal(note(b['T-11']).answered, 'abc1234567');
    assert.equal(note(b['T-11']).asked, null);
    assert.equal(d.action, 'wait');
    assert.equal(d.setStatus, 'building');
  });

  test('a PR ticket stuck on its build tickets stays put, quietly, until one can move', () => {
    const stuckNote = { cycle: 1, round: 0, redo: 0 };
    const d = next(prTicket([paused('T-11')], { ticket: { status: 'needs-human', state: stuckNote } }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, null);
    assert.equal(d.askHuman, false);
    assert.equal(d.state.reason, undefined);
  });

  test("a person's skip drops a build ticket; handoff counts it as built", () => {
    const skipped = next(prTicket([paused('T-11', { answer: { override: 'skip' } }), built('T-12')], { ticket: { status: 'building' }, pr: pr() }));
    const s = byId(skipped)['T-11'];
    assert.equal(s.action, 'skip');
    assert.equal(note(s).end, 'skip');
    assert.equal(s.state.reason, "dropped from the loop at a person's request");
    const after = next(prTicket([paused('T-11', { state: s.state }), built('T-12')], { ticket: { status: 'building' }, pr: pr() }));
    assert.equal(after.action, 'review');
    assert.deepEqual(after.buildTickets, ['T-12']);
    const handed = byId(next(prTicket([paused('T-11', { answer: { override: 'handoff' } })], { ticket: { status: 'building' }, pr: pr() })))['T-11'];
    assert.equal(handed.action, 'built');
    assert.equal(handed.setStatus, 'built');
  });

  test('an answer is kept for later when its build ticket still waits on another', () => {
    const d = next(prTicket([paused('T-11', { answer: 'ok', blockedBy: ['T-12'] }), building('T-12', { inFlight: true })], { ticket: { status: 'building' } }));
    const b = byId(d)['T-11'];
    assert.equal(b.action, 'needs_human');
    assert.equal(b.answerConsumed, undefined);
    assert.match(b.reason, /can't build yet/);
  });

  test('a build ticket at needs-human with no loop state waits on a person without a question', () => {
    const b = byId(next(prTicket([bt('T-11', { status: 'needs-human' })])))['T-11'];
    assert.equal(b.action, 'wait');
    assert.equal(b.waitingOnHuman, true);
    assert.equal(b.state, null);
  });

  test('a builder that returns without pushing, or a build ticket without a branch, goes to a person', () => {
    const b = byId(next(prTicket([building('T-11', { completed: 'build', inFlight: false }), bt('T-12', { branch: null })])));
    assert.equal(b['T-11'].action, 'needs_human');
    assert.match(b['T-11'].question, /without merging it into feat\/t-1-add-the-thing/);
    assert.equal(b['T-12'].action, 'needs_human');
    assert.match(b['T-12'].question, /no branch name/);
  });

  test('a PR ticket label on a build ticket goes to a person', () => {
    for (const label of ['in-review-loop-1', 'in-review-loop-2', 'in-review-loop-3']) {
      assert.equal(byId(next(prTicket([bt('T-11', { status: label })])))['T-11'].action, 'needs_human', label);
    }
  });
});

describe('build ticket dispatch bookkeeping', () => {
  test('a recent dispatch stamp counts as in flight; inFlight: false re-dispatches and counts it', () => {
    const stamped = building('T-11');
    assert.equal(byId(next(prTicket([stamped])))['T-11'].inFlight, true);
    const again = byId(next(prTicket([{ ...stamped, inFlight: false }])))['T-11'];
    assert.equal(again.action, 'build');
    assert.equal(note(again).redo, 1);
    assert.equal(again.setStatus, null);
  });

  test('past maxRedispatches the build ticket goes to a person', () => {
    const b = byId(next(prTicket([building('T-11', { state: { redo: 2 }, inFlight: false })])))['T-11'];
    assert.equal(b.action, 'needs_human');
    assert.match(b.question, /started 3 times/);
    assert.equal(note(b).redo, 0);
  });

  test('a closed build ticket is skipped and does not hold the PR; all closed and none built goes to a person', () => {
    for (const closed of [{ status: 'done' }, { status: 'closed' }]) {
      const d = next(prTicket([bt('T-11', { status: 'building', ...closed }), built('T-12')], { ticket: { status: 'building' }, pr: pr() }));
      assert.equal(byId(d)['T-11'].action, 'skip');
      assert.equal(d.action, 'review');
    }
    const none = next(prTicket([bt('T-11', { status: 'closed' })], { ticket: { status: 'building' } }));
    assert.equal(none.action, 'needs_human');
    assert.match(none.question, /nothing in it/);
  });

  test('a blocking cycle between build tickets puts each one at needs-human with a question naming the cycle', () => {
    const cycle = (extra = {}) => [bt('T-11', { blockedBy: ['T-12'], ...extra }), bt('T-12', { blockedBy: ['T-11'], ...extra })];
    const d = next(prTicket(cycle()));
    for (const b of d.builds) {
      assert.equal(b.action, 'needs_human');
      assert.equal(b.setStatus, 'needs-human');
      assert.equal(b.askHuman, true);
      assert.match(b.reason, /blocking cycle/);
      assert.match(b.state.reason, /^on a blocking cycle with T-1[12]$/);
      assert.match(b.question, /T-11/);
      assert.match(b.question, /T-12/);
      assert.ok(note(b).asked);
    }
    assert.equal(d.action, 'needs_human');
    assert.equal(d.state.reason, 'every remaining build ticket needs a person: T-11, T-12');
    const notes = Object.fromEntries(d.builds.map((b) => [b.ticket, b.state]));
    const asked = (extra = {}) =>
      cycle({ status: 'needs-human', ...extra }).map((b) => ({ ...b, state: notes[b.id] }));
    const quiet = next(prTicket(asked(), { ticket: { status: 'needs-human', state: d.state } }));
    for (const b of quiet.builds) {
      assert.equal(b.action, 'needs_human');
      assert.equal(b.askHuman, false);
    }
    assert.equal(quiet.action, 'needs_human');
    const [a, b] = asked({ answer: 'removed the relation' });
    const resumed = next(prTicket([{ ...a, blockedBy: [] }, b], { ticket: { status: 'needs-human', state: d.state } }));
    assert.equal(byId(resumed)['T-11'].action, 'build');
    assert.equal(byId(resumed)['T-12'].action, 'needs_human');
    assert.match(byId(resumed)['T-12'].reason, /can't build yet/);
    assert.equal(resumed.setStatus, 'building');
  });

  test('a build ticket blocked by a dropped sibling builds: dropping it satisfies the ordering', () => {
    const ticket = { status: 'building' };
    const dropped = bt('T-2', { status: 'needs-human', state: { redo: 0, end: 'skip' } });
    const d = next(prTicket([dropped, bt('T-3', { blockedBy: ['T-2'] })], { ticket }));
    assert.equal(byId(d)['T-2'].action, 'skip');
    assert.equal(byId(d)['T-3'].action, 'build');
    assert.equal(d.action, 'wait');
    const sameTick = next(prTicket([paused('T-2', { answer: { override: 'skip' } }), bt('T-3', { blockedBy: ['T-2'] })], { ticket }));
    assert.equal(byId(sameTick)['T-2'].action, 'skip');
    assert.equal(byId(sameTick)['T-3'].action, 'build');
  });

  test('a ready build ticket builds like a draft one, with nothing to report', () => {
    const d = next(prTicket([bt('T-11', { status: 'ready' }), bt('T-12', { status: 'draft' })]));
    assert.deepEqual(d.builds.map((b) => [b.action, b.setStatus]), [['build', 'building'], ['build', 'building']]);
    assert.equal(d.problems, undefined);
  });

  test('a build ticket blocked by an issue outside its PR ticket is reported and the relation ignored', () => {
    const d = next(prTicket([bt('T-11', { blockedBy: ['T-99'] })]));
    assert.equal(byId(d)['T-11'].action, 'build');
    assert.equal(d.problems.length, 1);
    assert.equal(d.problems[0].ticket, 'T-11');
    assert.equal(d.problems[0].blockedBy, 'T-99');
  });

  test('a built build ticket\'s worktree is removed when it is clean at the commit it was built into', () => {
    const wt = { path: BT_PATH, exists: true, branch: 'feat/t-11-part', head: H2, clean: true };
    const b = byId(next(prTicket([building('T-11', { completed: 'build', pushed: H2, inFlight: false, worktree: wt })])))['T-11'];
    assert.deepEqual(b.removeWorktree, { path: BT_PATH, branch: 'feat/t-11-part', repo: 'service-x' });
    const later = byId(next(prTicket([built('T-11', { state: { redo: 0, built: H2 }, worktree: wt })], { pr: pr() })))['T-11'];
    assert.ok(later.removeWorktree);
    const dirty = byId(next(prTicket([built('T-11', { worktree: { ...wt, head: H3 } })], { pr: pr() })))['T-11'];
    assert.equal(dirty.removeWorktree, undefined);
    assert.match(dirty.keepWorktree.reason, /not the commit it was built into/);
  });
});

describe('the PR ticket gates its build tickets', () => {
  test('no build starts until the PR ticket is ready or in the loop', () => {
    for (const ticket of [{ status: 'draft' }, { status: 'needs-human' }, { status: 'closed' }]) {
      const d = next(prTicket([bt('T-11')], { ticket }));
      assert.equal(d.action, 'skip');
      assert.equal(d.builds[0].action, 'wait');
      assert.equal(d.builds[0].setStatus, null);
      assert.equal(d.builds[0].state, null);
    }
  });

  test('build tickets wait while their PR ticket waits on a blocking PR ticket, and stack on it once it is handed off', () => {
    const waiting = next(prTicket([bt('T-11')], { blockers: [{ id: 'T-0', status: 'in-review-loop-1', repo: 'service-x' }] }));
    assert.equal(waiting.action, 'wait');
    assert.equal(waiting.builds[0].action, 'wait');
    const stacked = next(prTicket([bt('T-11')], { blockers: [{ id: 'T-0', status: 'needs-human', handedOff: true, repo: 'service-x', branch: 'feat/t-0-base', head: H3 }] }));
    assert.equal(stacked.builds[0].action, 'build');
    assert.equal(stacked.builds[0].base, 'feat/t-0-base');
    assert.equal(state(stacked).stack, 'T-0');
  });

  test('a builder result that comes back while the PR ticket is held is still recorded', () => {
    const d = next(prTicket([building('T-11', { completed: 'build', pushed: H2, inFlight: false })], { ticket: { status: 'needs-human' }, state: stateOf({ resume: 'review' }), pr: pr() }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.builds[0].action, 'built');
    assert.equal(d.builds[0].setStatus, 'built');
  });

  test('build tickets of an in-flight PR ticket wait', () => {
    const d = next(prTicket([built('T-11')], { ticket: { status: 'in-review-loop-1' }, pr: pr(), inFlight: true }));
    assert.equal(d.inFlight, true);
    assert.equal(d.builds[0].action, 'built');
  });

  test('rejects duplicate build tickets, unknown statuses and a wrong completed', () => {
    assert.throws(() => next(prTicket([bt('T-11'), bt('T-11')])), /twice/);
    assert.throws(() => next(prTicket([bt('T-1')])), /PR ticket itself/);
    assert.throws(() => next(prTicket([bt('T-11', { status: 'Building' })])), /not a status/);
    assert.throws(() => next(snap({ ticket: { status: 'in progress' } })), /not a status/);
    assert.throws(() => next(prTicket([bt('T-11', { completed: 'review' })])), /completed/);
  });
});

describe('plan with build tickets', () => {
  test('no parallelism cap by default: every ready build ticket is dispatched', () => {
    const unlimited = { ...config, maxParallel: null };
    const result = plan({ tickets: [prTicket(['A', 'B', 'C', 'D', 'E'].map((id) => bt(`T-1${id}`)))] }, unlimited);
    assert.equal(result.slots, null);
    assert.equal(result.dispatch.length, 5);
    assert.equal(result.done, false);
  });

  test('with a cap, build tickets of PR tickets that block other PR tickets go first', () => {
    const capped = { ...config, maxParallel: 1 };
    const later = prTicket([bt('T-21')], { ticket: { id: 'T-2' } });
    const first = prTicket([bt('T-31')], { ticket: { id: 'T-3', branch: 'feat/t-3-base' } });
    const blocked = prTicket([bt('T-41')], { ticket: { id: 'T-4', branch: 'feat/t-4-x' }, blockers: [{ id: 'T-3', status: 'ready', repo: 'service-x' }] });
    const result = plan({ tickets: [later, first, blocked] }, capped);
    assert.deepEqual(result.dispatch, ['T-31']);
    const queued = result.decisions[0].builds[0];
    assert.equal(queued.queued, true);
    assert.equal(queued.setStatus, null);
    assert.equal(queued.state, null);
  });

  test('in-flight builders use up slots, and reviews go before builds', () => {
    const capped = { ...config, maxParallel: 2 };
    const reviewReady = prTicket([built('T-21')], { ticket: { id: 'T-2', status: 'building' }, pr: pr() });
    const busy = prTicket([building('T-31', { inFlight: true }), bt('T-32')], { ticket: { id: 'T-3', status: 'building' } });
    const result = plan({ tickets: [busy, reviewReady] }, capped);
    assert.equal(result.inFlight, 1);
    assert.deepEqual(result.dispatch, ['T-2']);
  });

  test('a blocker PR ticket in the plan counts as handed off from its own loop state', () => {
    const base = snap({ ticket: { id: 'T-0', status: 'needs-human', branch: 'feat/t-0-base' }, state: HANDED, pr: pr({ branch: 'feat/t-0-base', head: H3 }) });
    const top = prTicket([bt('T-11')], { blockers: [{ id: 'T-0', status: 'needs-human', repo: 'service-x', prState: 'open', branch: 'feat/t-0-base', head: H3 }] });
    const result = plan({ tickets: [base, top] }, config);
    assert.equal(result.decisions[0].action, 'handoff');
    assert.equal(result.decisions[1].builds[0].action, 'build');
    assert.equal(result.decisions[1].builds[0].base, 'feat/t-0-base');
    const pausedBase = snap({ ticket: { id: 'T-0', status: 'needs-human', branch: 'feat/t-0-base' }, state: stateOf({ resume: 'review' }), pr: pr({ branch: 'feat/t-0-base', head: H3 }) });
    const paused = plan({ tickets: [pausedBase, top] }, config);
    assert.equal(paused.decisions[1].action, 'wait');
    assert.equal(paused.decisions[1].waitingOnHuman, true);
  });

  test('the last build ticket built with no PR yet: plan is not done, and the re-plan after opening the PR dispatches the review', () => {
    const ticket = { status: 'building' };
    const first = plan({ tickets: [prTicket([building('T-11', { completed: 'build', pushed: H2, inFlight: false })], { ticket })] }, config);
    const d = first.decisions[0];
    assert.deepEqual(d.openPr, { base: 'main', branch: BRANCH, stackedOn: null });
    assert.deepEqual(first.dispatch, []);
    assert.equal(first.inFlight, 0);
    assert.equal(first.done, false);
    const builtNote = byId(d)['T-11'].state;
    const again = plan({ tickets: [prTicket([built('T-11', { state: builtNote })], { ticket: { ...ticket, state: d.state }, state: d.state, pr: pr({ head: H2 }) })] }, config);
    assert.equal(again.decisions[0].action, 'review');
    assert.deepEqual(again.dispatch, ['T-1']);
  });

  test('cross-PR build ticket relations are listed in plan.problems', () => {
    const result = plan({ tickets: [prTicket([bt('T-11', { blockedBy: ['T-21'] })]), prTicket([bt('T-21')], { ticket: { id: 'T-2' } })] }, config);
    assert.deepEqual(result.problems.map((p) => [p.ticket, p.blockedBy]), [['T-11', 'T-21']]);
  });
});
