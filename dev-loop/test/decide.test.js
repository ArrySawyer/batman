import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, sameSha } from '../lib/decide.js';
import { fingerprint, parseState } from '../lib/state.js';
import { BRANCH, FAIL_TEXT, H1, H2, H3, HANDED, NOW_S, PASS_CLEAN, PASS_TEXT, config, green, stateOf, pr, review, snap } from './helpers.js';

const next = (s) => decide(s, config);
const state = (d) => parseState(d.state);
const PAUSED = { cycle: 1, round: 0, redo: 0 };
const reviewing = (extra = {}) => snap({ ticket: { status: 'in-review-loop-1' }, ...extra });

describe('start', () => {
  test('skips draft PR tickets, and untriaged needs-human tickets with no loop state', () => {
    for (const status of ['draft', 'needs-human']) {
      const d = next(snap({ ticket: { status } }));
      assert.equal(d.action, 'skip');
      assert.equal(d.terminal, true);
      assert.equal(d.setStatus, null);
      assert.equal(d.state, null);
      assert.match(d.reason, /waiting for a person to set ready/);
    }
  });

  test("builds a ready ticket on the ticket's branch, setting it to building", () => {
    const d = next(snap({ defaultBranch: 'master' }));
    assert.equal(d.action, 'build');
    assert.equal(d.setStatus, 'building');
    assert.equal(d.base, 'master');
    assert.equal(d.branch, BRANCH);
    assert.deepEqual(d.agent, config.builder);
    assert.deepEqual(d.state, { schemaVersion: 1, cycle: 1, round: 0, run: 'build', at: NOW_S });
    assert.equal(d.round, 0);
    assert.equal(d.cycle, 1);
  });

  test('a ticket without a branch name goes to a person instead of inventing one', () => {
    for (const branch of [null, '', '  ']) {
      const d = next(snap({ ticket: { branch } }));
      assert.equal(d.action, 'needs_human');
      assert.equal(d.setStatus, 'needs-human');
      assert.match(d.question, /no branch name/);
      assert.equal(d.branch, undefined);
    }
  });

  test('review and fix decisions carry the ticket branch too', () => {
    const d = next(snap({ ticket: { status: 'building' }, pr: pr() }));
    assert.equal(d.action, 'review');
    assert.equal(d.branch, BRANCH);
  });

  test('a ticket already at the status its decision names is left alone', () => {
    assert.equal(next(snap({ ticket: { status: 'building' }, pr: pr() })).setStatus, 'in-review-loop-1');
    assert.equal(next(reviewing({ pr: pr(), review: review(FAIL_TEXT), completed: 'review' })).setStatus, null, 'a fix in round 1 stays on loop 1');
  });

  test('skips done and closed tickets and merged PRs whatever else the snapshot says', () => {
    for (const status of ['done', 'closed']) {
      const d = next(snap({ ticket: { status }, pr: pr() }));
      assert.equal(d.action, 'skip', status);
      assert.equal(d.reason, `ticket is ${status}`);
      assert.equal(d.setStatus, null);
      assert.equal(d.state, null);
    }
    assert.equal(next(snap({ ticket: {} })).action, 'build');
  });

  test('a merged PR skips the ticket and marks it done, once', () => {
    for (const status of ['needs-human', 'in-review-loop-2', 'ready']) {
      const d = next(snap({ ticket: { status }, state: HANDED, pr: pr({ state: 'MERGED' }) }));
      assert.equal(d.action, 'skip', status);
      assert.equal(d.reason, 'PR is merged');
      assert.equal(d.setStatus, 'done', status);
      assert.equal(d.state, null);
    }
    assert.equal(next(snap({ ticket: { status: 'done' }, pr: pr({ state: 'merged' }) })).setStatus, null, 'already done');
  });

  test('an unknown status is refused, naming it; built on a PR ticket goes to a person', () => {
    for (const status of ['Deploying', 'in progress', 'Ready']) {
      assert.throws(() => next(snap({ ticket: { status } })), new RegExp(`snapshot.ticket.status "${status}" is not a status`));
      assert.throws(() => next(snap({ blockers: [{ id: 'T-0', status }] })), new RegExp(`blocker T-0: status "${status}" is not a status`));
      assert.throws(() => next(snap({ buildTickets: [{ id: 'T-2', status }] })), new RegExp(`buildTickets\\[T-2\\].status "${status}" is not a status`));
    }
    const d = next(snap({ ticket: { status: 'built' } }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, 'needs-human');
    assert.match(d.state.reason, /^built is a build ticket status/);
    const none = next(snap({ ticket: { status: null } }));
    assert.equal(none.action, 'needs_human');
    assert.match(none.reason, /has no status/);
  });
});

describe('blockers and stacking', () => {
  const ready = (extra = {}) => ({ id: 'T-0', status: 'needs-human', handedOff: true, branch: 'feat/t-0-base', head: H3, repo: 'service-x', ...extra });

  test('waits for a blocker that is still being built', () => {
    const d = next(snap({ blockers: [{ id: 'T-0', status: 'in-review-loop-1' }] }));
    assert.equal(d.action, 'wait');
    assert.deepEqual(d.waitingOn, ['T-0']);
    assert.equal(d.waitingOnHuman, false);
    assert.equal(d.setStatus, null);
    assert.equal(d.state, null);
  });

  test('waits for a ready blocker the loop has not started yet', () => {
    const d = next(snap({ blockers: [{ id: 'T-0', status: 'ready' }] }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnHuman, false);
  });

  test('waits on a person when a blocker needs a person or will never be built', () => {
    for (const blocker of [{ id: 'T-0', status: 'needs-human' }, { id: 'T-0', status: 'draft' }, { id: 'T-0', status: 'needs-human', handedOff: false }]) {
      const d = next(snap({ blockers: [blocker] }));
      assert.equal(d.action, 'wait');
      assert.equal(d.waitingOnHuman, true);
    }
  });

  test('stacks on a same-repo blocker that is handed-off and records it in the loop state', () => {
    const d = next(snap({ blockers: [ready()] }));
    assert.equal(d.action, 'build');
    assert.equal(d.base, 'feat/t-0-base');
    assert.equal(d.branch, BRANCH);
    assert.equal(d.stackedOn, 'T-0');
    assert.equal(state(d).stack, 'T-0');
    assert.equal(state(d).onto, H3);
  });

  test('a blocker in another repo never holds the build: builds on the default branch, never stacks', () => {
    for (const blocker of [
      ready({ repo: 'service-y' }),
      ready({ repo: 'service-y', status: 'ready', handedOff: false }),
      ready({ repo: 'service-y', status: 'needs-human', handedOff: false }),
      ready({ repo: 'service-y', status: 'draft', handedOff: false }),
    ]) {
      const d = next(snap({ blockers: [blocker], defaultBranch: 'main' }));
      assert.equal(d.action, 'build');
      assert.equal(d.base, 'main');
      assert.equal(d.stackedOn, null);
      assert.equal(state(d).stack, null);
    }
  });

  test('a blocker in another repo that closed without a merged PR does not stop the build either', () => {
    const d = next(snap({ blockers: [ready({ repo: 'service-y', prState: 'closed', handedOff: false })], defaultBranch: 'main' }));
    assert.equal(d.action, 'build');
  });

  test('a same-repo blocker still gates alongside one in another repo', () => {
    const d = next(snap({ blockers: [ready({ repo: 'service-y' }), ready({ id: 'T-2', status: 'ready', handedOff: false })] }));
    assert.equal(d.action, 'wait');
    assert.deepEqual(d.waitingOn, ['T-2']);
  });

  test('a blocker whose repo is unknown still waits on a person', () => {
    const d = next(snap({ blockers: [ready({ repo: null })] }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnHuman, true);
    assert.match(d.reason, /repo is unknown/);
  });

  test('uses the default branch once blockers are merged', () => {
    const d = next(snap({ blockers: [{ id: 'T-0', prState: 'merged', status: 'needs-human', handedOff: true }, { id: 'T-2', status: 'done', prState: 'merged' }], defaultBranch: 'main' }));
    assert.equal(d.action, 'build');
    assert.equal(d.base, 'main');
    assert.equal(d.stackedOn, null);
    assert.equal(state(d).stack, null);
  });

  test('cannot stack on two unmerged blockers', () => {
    const d = next(snap({ blockers: [ready(), ready({ id: 'T-2', branch: 'b' })] }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnHuman, true);
    assert.deepEqual(d.waitingOn, ['T-0', 'T-2']);
  });

  test('a stack blocker without a branch or head waits on a person', () => {
    for (const blocker of [ready({ branch: null }), ready({ head: null })]) {
      const d = next(snap({ blockers: [blocker] }));
      assert.equal(d.action, 'wait');
      assert.equal(d.waitingOnHuman, true);
    }
  });

  test('blockers stop gating once the PR exists', () => {
    const d = next(snap({ ticket: { status: 'building' }, pr: pr(), blockers: [{ id: 'T-0', status: 'needs-human' }] }));
    assert.equal(d.action, 'review');
  });

  describe('keeping a stack healthy', () => {
    const stacked = (extra = {}) => stateOf({ cycle: 1, round: 0, verdict: 'PASS', reviewed: H1, bad: 0, stack: 'T-0', onto: H3, ...extra });
    const stackedPr = (extra = {}) => pr({ base: 'feat/t-0-base', ...extra });

    test('nothing to do while the blocker is where the PR was built', () => {
      const d = next(reviewing({ state: stacked(), pr: stackedPr(), blockers: [ready()], ci: green() }));
      assert.equal(d.action, 'handoff');
    });

    test('blocker merged: merge the default branch in, without touching the PR base', () => {
      const d = next(reviewing({ state: stacked(), pr: stackedPr(), blockers: [ready({ prState: 'merged' })], ci: green() }));
      assert.equal(d.action, 'update_base');
      assert.equal(d.setStatus, null); // still loop 1: no fix pass charged yet
      assert.equal(d.base, 'main');
      assert.equal(d.stackedOn, 'T-0');
      assert.equal(d.blockerMerged, true);
      assert.equal(d.onto, undefined);
      assert.equal(d.retarget, undefined);
      assert.deepEqual(d.agent, config.fixer);
      assert.equal(d.branch, BRANCH);
    });

    test('blocker squash-merged after GitHub retargeted the PR still needs a base update', () => {
      const d = next(reviewing({ state: stacked(), pr: stackedPr({ base: 'main' }), blockers: [ready({ prState: 'merged' })] }));
      assert.equal(d.action, 'update_base');
      assert.equal(d.base, 'main');
    });

    test('a finished base update after the merge, with GitHub already retargeted, clears the stack and reviews', () => {
      const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stacked(), pr: stackedPr({ head: H2, base: 'main' }), blockers: [ready({ prState: 'merged' })], completed: 'update_base', mergedFrom: H1 }));
      assert.equal(d.action, 'review');
      assert.equal(d.setStatus, null);
      assert.equal(state(d).stack, null);
      assert.equal(state(d).onto, null);
      assert.equal(state(d).up, null);
    });

    test('a finished base update after the merge, with the PR still on the old base, asks a person to retarget', () => {
      const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stacked(), pr: stackedPr({ head: H2 }), blockers: [ready({ prState: 'merged' })], completed: 'update_base', mergedFrom: H1 }));
      assert.equal(d.action, 'retarget');
      assert.equal(d.setStatus, 'needs-human');
      assert.equal(d.terminal, true);
      assert.equal(d.base, 'main');
      assert.equal(d.waitingOnHuman, true);
      assert.equal(d.agent, undefined);
      assert.match(d.question, /from feat\/t-0-base to main in GitHub/);
      assert.equal(state(d).up, H1);
      assert.equal(state(d).rt, 'main');
      assert.equal(state(d).stack, 'T-0');
    });

    test('blocker branch moved after the dependent was built: merge its new head in', () => {
      const d = next(reviewing({ state: stacked(), pr: stackedPr(), blockers: [ready({ head: H2 })], ci: green() }));
      assert.equal(d.action, 'update_base');
      assert.equal(d.base, 'feat/t-0-base');
      assert.equal(d.blockerMerged, undefined);
    });

    test('a finished base update from the moved blocker records the commit it merged', () => {
      const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stacked(), pr: stackedPr({ head: H2 }), blockers: [ready({ head: H2 })], completed: 'update_base', mergedFrom: H2.slice(0, 7) }));
      assert.equal(d.action, 'review');
      assert.equal(state(d).onto, H2.slice(0, 7));
    });

    test('a hand-off PR whose blocker moved gets a base update too', () => {
      const d = next(snap({ ticket: { status: 'needs-human' }, state: stacked({ end: 'handoff' }), pr: stackedPr({ draft: false }), blockers: [ready({ head: H2 })] }));
      assert.equal(d.action, 'update_base');
      assert.equal(d.setStatus, 'in-review-loop-1');
    });

    test("base behind (git says so): the blocker's branch is merged in before any review, even when its recorded head matches", () => {
      for (const state of [stacked(), stateOf({ cycle: 1, round: 0, stack: 'T-0', onto: H3 })]) {
        const d = next(reviewing({ state, pr: { ...stackedPr(), baseBehind: true }, blockers: [ready()], ci: green() }));
        assert.equal(d.action, 'update_base', state);
        assert.equal(d.base, 'feat/t-0-base');
        assert.equal(d.stackedOn, 'T-0');
        assert.equal(d.blockerMerged, undefined);
        assert.deepEqual(d.agent, config.fixer);
        assert.equal(d.branch, BRANCH);
        assert.match(d.reason, /lacks/);
      }
    });

    test('base behind with no recorded onto at all (older state) still updates the base', () => {
      const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0, stack: 'T-0' }), pr: { ...stackedPr(), baseBehind: true }, blockers: [ready()] }));
      assert.equal(d.action, 'update_base');
    });

    test('baseBehind false, null or absent changes nothing', () => {
      for (const baseBehind of [false, null, undefined, 'yes']) {
        const d = next(reviewing({ state: stacked(), pr: { ...stackedPr(), baseBehind }, blockers: [ready()], ci: green() }));
        assert.equal(d.action, 'handoff', String(baseBehind));
      }
    });

    test('baseBehind on a PR that is not stacked is ignored', () => {
      const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0, verdict: 'PASS', reviewed: H1 }), pr: { ...pr(), baseBehind: true }, ci: green() }));
      assert.equal(d.action, 'handoff');
    });

    test('a base that is behind is updated before the first review of a PR that was never reviewed', () => {
      const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0, stack: 'T-0', onto: H3 }), pr: { ...stackedPr(), baseBehind: true }, blockers: [ready()] }));
      assert.equal(d.action, 'update_base');
    });

    test('a base update with no agent in flight only: a running subagent keeps the decision a wait', () => {
      const d = next(reviewing({ state: stacked(), pr: { ...stackedPr(), baseBehind: true }, blockers: [ready()], inFlight: true }));
      assert.equal(d.action, 'wait');
      assert.equal(d.inFlight, true);
    });

    test('a blocker that may still push is not merged in: the stacked PR is held, behind or not', () => {
      const d = next(reviewing({ state: stacked(), pr: { ...stackedPr(), baseBehind: true }, blockers: [ready({ status: 'in-review-loop-1', handedOff: false })], ci: green() }));
      assert.equal(d.action, 'wait');
      assert.equal(d.hold, undefined);
      assert.match(d.reason, /waiting for blocker T-0/);
    });

    test('a finished base update (behind or not) records the commit it merged and goes to review', () => {
      const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stacked(), pr: { ...stackedPr({ head: H2 }), baseBehind: true }, blockers: [ready()], completed: 'update_base', mergedFrom: H3 }));
      assert.equal(d.action, 'review');
      assert.equal(state(d).onto, H3);
    });

    test('a hand-off PR whose base is behind is reopened for a base update', () => {
      const d = next(snap({ ticket: { status: 'needs-human' }, state: stacked({ end: 'handoff' }), pr: { ...stackedPr({ draft: false }), baseBehind: true }, blockers: [ready()] }));
      assert.equal(d.action, 'update_base');
      assert.equal(d.handoffUpdated, true);
      assert.equal(d.setStatus, 'in-review-loop-1');
    });

    test('PR base differs from the blocker branch: ask a person to retarget', () => {
      const d = next(reviewing({ state: stacked(), pr: stackedPr({ base: 'main' }), blockers: [ready()], ci: green() }));
      assert.equal(d.action, 'retarget');
      assert.equal(d.setStatus, 'needs-human');
      assert.equal(d.base, 'feat/t-0-base');
      assert.equal(d.agent, undefined);
    });

    test('stacked on a ticket that is no longer a blocker goes to a person', () => {
      assert.equal(next(reviewing({ state: stacked(), pr: stackedPr(), blockers: [] })).action, 'needs_human');
    });
  });
});

describe('build', () => {
  test('re-dispatches the build after a restart mid-build', () => {
    const d = next(snap({ ticket: { status: 'building' } }));
    assert.equal(d.action, 'build');
    assert.equal(d.setStatus, null);
  });

  test('a builder that returns without a PR goes to a person', () => {
    const d = next(snap({ ticket: { status: 'building' }, completed: 'build' }));
    assert.equal(d.action, 'needs_human');
  });

  test('Building with a PR moves to review', () => {
    const d = next(snap({ ticket: { status: 'building' }, state: stateOf({ cycle: 1, round: 0, bad: 0 }), pr: pr(), completed: 'build' }));
    assert.equal(d.action, 'review');
    assert.equal(d.setStatus, 'in-review-loop-1');
    assert.deepEqual(d.agent, config.reviewer);
  });

  test('a ready PR ticket that already has an open PR goes to review', () => {
    assert.equal(next(snap({ pr: pr() })).action, 'review');
  });
});

describe('review', () => {
  test('dispatches a review when the current head has none', () => {
    const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0 }), pr: pr() }));
    assert.equal(d.action, 'review');
    assert.equal(d.setStatus, null);
  });

  test('FAIL goes to fix and counts a round; the first fix stays on loop 1', () => {
    const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0 }), pr: pr(), review: review(FAIL_TEXT), completed: 'review' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.setStatus, null);
    assert.equal(d.round, 1);
    assert.deepEqual(d.agent, config.fixer);
    assert.deepEqual(d.findings, [{ id: 'SPEC-1', text: 'missing validation' }]);
    assert.deepEqual(state(d), { ...parseState(stateOf({ cycle: 1 })), round: 1, verdict: 'FAIL', reviewed: H1, run: 'fix', at: NOW_S });
  });

  test('PASS with green CI on the current head hands off: handed-off, PR marked ready', () => {
    const d = next(reviewing({ state: stateOf({ cycle: 1, round: 1 }), pr: pr(), review: review(PASS_CLEAN), ci: green() }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.setStatus, 'needs-human');
    assert.equal(d.markReady, true);
    assert.equal(d.terminal, true);
  });

  test('a short review head matches the full PR head by prefix', () => {
    const d = next(reviewing({ pr: pr(), review: review(PASS_CLEAN, H1.slice(0, 7)), ci: green(H1.slice(0, 7)) }));
    assert.equal(d.action, 'handoff');
    assert.equal(state(d).bad, 0);
  });

  test('sameSha needs at least 7 characters to match by prefix', () => {
    assert.equal(sameSha(H1, H1.slice(0, 7)), true);
    assert.equal(sameSha(H1.slice(0, 6), H1), false);
    assert.equal(sameSha('abc', 'abc'), true);
    assert.equal(sameSha(null, H1), false);
    assert.equal(sameSha(H1.toUpperCase(), H1.slice(0, 8)), true);
  });

  test('PASS with pending CI waits on CI and records the verdict', () => {
    const d = next(reviewing({ pr: pr(), review: review(PASS_CLEAN), ci: { status: 'pending', head: H1 } }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnHuman, false);
    assert.equal(d.waitingOnCi, true);
    assert.equal(state(d).verdict, 'PASS');
    assert.equal(state(d).reviewed, H1);
  });

  test('green CI on an older head is not a PASS: wait for CI on the current head', () => {
    const d = next(reviewing({ state: stateOf({ verdict: 'PASS', reviewed: H1 }), pr: pr(), ci: green(H2) }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnCi, true);
  });

  test('ci.head is required when CI reports success or failure', () => {
    assert.throws(() => next(reviewing({ pr: pr(), ci: { status: 'success' } })), /ci\.head/);
    assert.throws(() => next(reviewing({ pr: pr(), ci: { status: 'failure' } })), /ci\.head/);
  });

  test('a recorded PASS is reused on the next poll without another review', () => {
    const d = next(reviewing({ state: stateOf({ verdict: 'PASS', reviewed: H1 }), pr: pr(), ci: green() }));
    assert.equal(d.action, 'handoff');
  });

  test('PASS with failing CI is not a PASS: fix', () => {
    const d = next(reviewing({ pr: pr(), review: review(PASS_CLEAN), ci: { status: 'failure', head: H1, logsReadable: true, url: 'https://ci/1' } }));
    assert.equal(d.action, 'fix');
    assert.equal(d.round, 1);
    assert.equal(d.findings[0].id, 'CI-1');
  });

  test('failing CI with unreadable logs goes to a person with the check link', () => {
    const d = next(reviewing({ pr: pr(), review: review(PASS_CLEAN), ci: { status: 'failure', head: H1, logsReadable: false, url: 'https://buildkite.com/x/1' } }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.ciUrl, 'https://buildkite.com/x/1');
    assert.match(d.question, /buildkite\.com\/x\/1/);
    assert.equal(state(d).resume, 'fix');
  });

  test('no CI checks within the grace period after the latest push is pending', () => {
    const d = next(reviewing({ pr: pr({ pushedAt: '2026-11-05T11:55:00Z' }), review: review(PASS_CLEAN), ci: { status: 'none' } }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnCi, true);
  });

  test('no CI checks after the grace period hands off without asking, saying why', () => {
    const d = next(reviewing({ pr: pr({ pushedAt: '2026-11-05T11:45:00Z', draft: false }), review: review(PASS_CLEAN), ci: { status: 'none' } }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.terminal, true);
    assert.equal(d.askHuman, undefined);
    assert.equal(d.question, undefined);
    assert.equal(d.markReady, false);
    assert.equal(state(d).end, 'handoff');
    assert.equal(d.state.reason, 'ready to merge, review passed, no CI checks reported after 10 minutes');
    assert.match(d.reason, /no CI checks.*10 minutes/);
  });

  test('a draft PR with no CI checks after the grace period is marked ready', () => {
    const d = next(reviewing({ pr: pr({ pushedAt: '2026-11-05T11:45:00Z', draft: true }), review: review(PASS_CLEAN), ci: { status: 'none' } }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.markReady, true);
  });

  test('the no-CI hand-off names the configured grace period', () => {
    const d = decide(reviewing({ pr: pr({ pushedAt: '2026-11-05T11:20:00Z' }), review: review(PASS_CLEAN), ci: { status: 'none' } }), { ...config, ciGraceMinutes: 30 });
    assert.equal(d.action, 'handoff');
    assert.match(d.state.reason, /after 30 minutes/);
  });

  test('the grace period honours config.ciGraceMinutes', () => {
    const d = decide(reviewing({ pr: pr({ pushedAt: '2026-11-05T11:45:00Z' }), review: review(PASS_CLEAN), ci: { status: 'none' } }), { ...config, ciGraceMinutes: 30 });
    assert.equal(d.action, 'wait');
  });

  test('an invalid, headless, stale, structured or missing review never counts: review again, then a person', () => {
    const cases = [
      { review: review('') },
      { review: review('LGTM') },
      { review: { text: PASS_TEXT } },
      { review: review(PASS_CLEAN, H2) },
      { review: { verdict: 'PASS', blocking: [], nits: [], head: H1 } },
      { review: {} },
      { completed: 'review' },
    ];
    for (const extra of cases) {
      const first = next(reviewing({ pr: pr(), ci: green(), ...extra }));
      assert.equal(first.action, 'review', JSON.stringify(extra));
      assert.equal(state(first).bad, 1);
      assert.equal(state(first).verdict, null);
      const second = next(reviewing({ state: first.state, pr: pr(), ci: green(), ...extra }));
      assert.equal(second.action, 'needs_human');
      assert.equal(state(second).resume, 'review');
    }
  });

  test('a valid review resets the invalid counter', () => {
    const d = next(reviewing({ state: stateOf({ bad: 1 }), pr: pr(), review: review(FAIL_TEXT) }));
    assert.equal(state(d).bad, 0);
  });

  test('a recorded FAIL with no review this tick (a queued fix) fixes with no findings: the brief takes them from the PR body', () => {
    const d = next(reviewing({ state: stateOf({ verdict: 'FAIL', reviewed: H1, round: 0 }), pr: pr() }));
    assert.equal(d.action, 'fix');
    assert.equal(d.round, 1);
    assert.deepEqual(d.findings, []);
  });
});

describe('round cap', () => {
  const failAt = (round) => next(reviewing({ state: stateOf({ cycle: 1, round }), pr: pr(), review: review(FAIL_TEXT) }));

  test('allows fixes up to maxRounds', () => {
    assert.equal(failAt(0).action, 'fix');
    assert.equal(failAt(2).action, 'fix');
    assert.equal(failAt(2).round, 3);
  });

  test('a FAIL after maxRounds fixes goes to a person with the open findings', () => {
    const d = failAt(3);
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, 'needs-human');
    assert.equal(d.round, 3);
    assert.match(d.question, /\[SPEC-1\] missing validation/);
    assert.deepEqual(d.findings, [{ id: 'SPEC-1', text: 'missing validation' }]);
    assert.equal(state(d).resume, 'fix');
    assert.equal(state(d).asked, fingerprint(d.question));
  });

  test('a full cycle: three fixes then a person', () => {
    let body = stateOf({ cycle: 1, round: 0, bad: 0 });
    const heads = [H1, H2, H3, 'd4d4d4d4d4'];
    const actions = [];
    for (const head of heads) {
      const d = next(reviewing({ state: body, pr: pr({ head }), review: review(FAIL_TEXT, head) }));
      actions.push(d.action);
      body = d.state;
    }
    assert.deepEqual(actions, ['fix', 'fix', 'fix', 'needs_human']);
  });

  test('the loop statuses: loop N holds review N and fix N, and the final check review stays on loop 3', () => {
    const heads = [H1, H2, H3, 'd4d4d4d4d4d4d4d4', 'e5e5e5e5e5e5e5e5'];
    let label = 'building';
    let line = null;
    const walk = [];
    const apply = (d) => {
      label = d.setStatus ?? label;
      line = d.state;
      walk.push(`${d.action}:${label}`);
    };
    apply(next(snap({ ticket: { status: label }, state: null, pr: pr({ head: heads[0] }) })));
    for (let i = 0; i < 4; i += 1) {
      const failed = next(snap({ ticket: { status: label }, state: line, pr: pr({ head: heads[i] }), review: review(FAIL_TEXT, heads[i]), completed: 'review' }));
      apply(failed);
      if (failed.action !== 'fix') break;
      apply(next(snap({ ticket: { status: label }, state: line, pr: pr({ head: heads[i + 1] }), completed: 'fix' })));
    }
    assert.deepEqual(walk, [
      'review:in-review-loop-1',
      'fix:in-review-loop-1',
      'review:in-review-loop-2',
      'fix:in-review-loop-2',
      'review:in-review-loop-3',
      'fix:in-review-loop-3',
      'review:in-review-loop-3',
      'needs_human:needs-human',
    ]);
  });

  test('with maxRounds below 3 the loop statuses follow the same mapping and the cap comes sooner', () => {
    const one = { ...config, maxRounds: 1 };
    const fix = decide(reviewing({ state: stateOf({ round: 0 }), pr: pr(), review: review(FAIL_TEXT), completed: 'review' }), one);
    assert.equal(fix.action, 'fix');
    const again = decide(snap({ ticket: { status: 'in-review-loop-1' }, state: fix.state, pr: pr({ head: H2 }), completed: 'fix' }), one);
    assert.equal(again.setStatus, 'in-review-loop-2');
    const capped = decide(snap({ ticket: { status: 'in-review-loop-2' }, state: again.state, pr: pr({ head: H2 }), review: review(FAIL_TEXT, H2), completed: 'review' }), one);
    assert.equal(capped.action, 'needs_human');
  });

  test('the cap honours config.maxRounds', () => {
    const d = decide(reviewing({ state: stateOf({ round: 1 }), pr: pr(), review: review(FAIL_TEXT) }), { ...config, maxRounds: 1 });
    assert.equal(d.action, 'needs_human');
  });
});

describe('fix', () => {
  const fixing = (extra) => snap({ ticket: { status: 'in-review-loop-1' }, ...extra });

  test('a finished fix goes back to review, on the next loop', () => {
    const d = next(fixing({ state: stateOf({ round: 1, verdict: 'FAIL', reviewed: H1, run: 'fix', at: NOW_S - 60 }), pr: pr({ head: H2 }), completed: 'fix' }));
    assert.equal(d.action, 'review');
    assert.equal(d.setStatus, 'in-review-loop-2');
    assert.equal(d.round, 1);
    assert.equal(state(d).verdict, null);
    assert.equal(state(d).run, 'review');
  });

  test('a fixer that pushed nothing is not a finished pass: no round charged, no review of the same head, a person is asked', () => {
    const d = next(fixing({ state: stateOf({ round: 1, verdict: 'FAIL', reviewed: H1, run: 'fix', at: NOW_S - 60 }), pr: pr(), completed: 'fix' }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.round, 0);
    assert.equal(state(d).resume, 'fix');
    assert.match(d.question, /without pushing anything/);
    const answered = next(snap({ ticket: { status: 'needs-human' }, state: d.state, pr: pr(), answer: 'fix it like so' }));
    assert.equal(answered.action, 'fix');
    assert.equal(answered.round, 1);
  });

  test('a CI fix that pushed nothing is not reviewed either', () => {
    const body = stateOf({ round: 1, verdict: 'PASS', reviewed: H1, run: 'fix', at: NOW_S - 60 });
    const d = next(fixing({ state: body, pr: pr(), completed: 'fix', ci: { status: 'failure', head: H1, logsReadable: true } }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.round, 0);
  });

  test('new commits since the recorded FAIL mean review', () => {
    assert.equal(next(fixing({ state: stateOf({ round: 1, verdict: 'FAIL', reviewed: H1 }), pr: pr({ head: H2 }) })).action, 'review');
  });

  test('in the loop without a PR goes to a person', () => {
    assert.equal(next(fixing({})).action, 'needs_human');
  });
});

describe('the nit pass', () => {
  const looping = (extra = {}) => snap({ ticket: { status: 'in-review-loop-2' }, ...extra });
  const NITS = [{ id: 'STD-2', text: 'rename x' }];

  test('a PASS with nits and no blocking findings sends one fixer pass for the nits, charging no round', () => {
    const d = next(looping({ state: stateOf({ cycle: 1, round: 1 }), pr: pr(), review: review(PASS_TEXT), completed: 'review', ci: green() }));
    assert.equal(d.action, 'fix');
    assert.equal(d.nitPass, true);
    assert.deepEqual(d.findings, NITS);
    assert.deepEqual(d.agent, config.fixer);
    assert.equal(d.round, 1);
    assert.equal(d.setStatus, null, 'stays on the loop of the review it follows');
    assert.equal(d.terminal, false);
    assert.deepEqual(state(d), { ...parseState(stateOf({ cycle: 1 })), round: 1, verdict: 'PASS', reviewed: H1, np: 1, run: 'fix', at: NOW_S });
  });

  test('the nit pass comes before CI is looked at, and a PASS without nits still hands off', () => {
    for (const ci of [{ status: 'pending', head: H1 }, { status: 'failure', head: H1, logsReadable: true }, green()]) {
      const d = next(reviewing({ pr: pr(), review: review(PASS_TEXT), ci }));
      assert.equal(d.action, 'fix', ci.status);
      assert.equal(d.nitPass, true);
    }
    assert.equal(next(reviewing({ pr: pr(), review: review(PASS_CLEAN), ci: green() })).action, 'handoff');
  });

  test('the nit pass keeps the loop status of its review, even at the last loop', () => {
    const first = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 1, round: 1 }), pr: pr(), review: review(PASS_TEXT), completed: 'review', ci: green() }));
    assert.equal(first.action, 'fix');
    assert.equal(first.setStatus, 'in-review-loop-2', 'the review after fix 1 was on loop 2');
    const last = next(snap({ ticket: { status: 'in-review-loop-3' }, state: stateOf({ cycle: 1, round: 3 }), pr: pr(), review: review(PASS_TEXT), completed: 'review', ci: green() }));
    assert.equal(last.action, 'fix', 'the round cap is for blocking findings only');
    assert.equal(last.round, 3);
    assert.equal(last.setStatus, null);
  });

  test('a returned nit pass hands off without another review, whether or not it changed the head', () => {
    const owed = stateOf({ cycle: 1, round: 1, verdict: 'PASS', reviewed: H1, np: 1, run: 'fix', at: NOW_S - 60 });
    const changed = next(looping({ state: owed, pr: pr({ head: H2 }), completed: 'fix', ci: green(H2) }));
    assert.equal(changed.action, 'handoff');
    assert.deepEqual({ np: state(changed).np, reviewed: state(changed).reviewed, verdict: state(changed).verdict }, { np: 2, reviewed: H2, verdict: 'PASS' });
    const unchanged = next(looping({ state: owed, pr: pr(), completed: 'fix', ci: green() }));
    assert.equal(unchanged.action, 'handoff');
    assert.equal(state(unchanged).np, 2);
  });

  test('after the nit pass CI on the final head still decides: pending waits, failing is handled as usual', () => {
    const owed = stateOf({ cycle: 1, round: 1, verdict: 'PASS', reviewed: H1, np: 1, run: 'fix', at: NOW_S - 60 });
    const waiting = next(looping({ state: owed, pr: pr({ head: H2, pushedAt: '2026-11-05T11:59:00Z' }), completed: 'fix', ci: green(H1) }));
    assert.equal(waiting.action, 'wait');
    assert.equal(waiting.waitingOnCi, true);
    const failing = next(looping({ state: owed, pr: pr({ head: H2 }), completed: 'fix', ci: { status: 'failure', head: H2, logsReadable: true } }));
    assert.equal(failing.action, 'fix');
    assert.equal(failing.nitPass, undefined);
    assert.equal(failing.findings[0].id, 'CI-1');
    assert.equal(failing.round, 2, 'a CI fix is a blocking round');
    const poll = next(looping({ state: waiting.state, pr: pr({ head: H2 }), ci: green(H2) }));
    assert.equal(poll.action, 'handoff');
  });

  test('the nit pass is done once per cycle: a later review with nits hands off', () => {
    const done = stateOf({ cycle: 1, round: 2, verdict: 'PASS', reviewed: H1, np: 2 });
    const d = next(looping({ state: done, pr: pr({ head: H2 }), review: review(PASS_TEXT, H2), completed: 'review', ci: green(H2) }));
    assert.equal(d.action, 'handoff');
    assert.equal(state(d).np, 2);
  });

  test('blocking findings are fixed together with the nits, then reviewed again; the nit pass follows the first clean-of-blockers review', () => {
    const failText = 'VERDICT: FAIL\n\nBlocking:\n- [SPEC-1] missing validation\n\nNits:\n- [STD-2] rename x\n';
    const fix = next(reviewing({ state: stateOf({ cycle: 1, round: 0 }), pr: pr(), review: review(failText), completed: 'review' }));
    assert.equal(fix.action, 'fix');
    assert.equal(fix.round, 1);
    assert.equal(fix.nitPass, undefined);
    assert.deepEqual(fix.nits, NITS);
    assert.equal(state(fix).np, 0);
    const again = next(snap({ ticket: { status: 'in-review-loop-1' }, state: fix.state, pr: pr({ head: H2 }), completed: 'fix' }));
    assert.equal(again.action, 'review');
    const nit = next(snap({ ticket: { status: 'in-review-loop-2' }, state: again.state, pr: pr({ head: H2 }), review: review(PASS_TEXT, H2), completed: 'review', ci: green(H2) }));
    assert.equal(nit.action, 'fix');
    assert.equal(nit.nitPass, true);
    assert.equal(nit.round, 1, 'still one blocking round charged');
  });

  test('a nit pass still owed (queued) is dispatched from the state, with the findings left to the PR body', () => {
    const d = next(looping({ state: stateOf({ cycle: 1, round: 1, verdict: 'PASS', reviewed: H1, np: 1 }), pr: pr(), ci: green() }));
    assert.equal(d.action, 'fix');
    assert.equal(d.nitPass, true);
    assert.deepEqual(d.findings, []);
    assert.equal(d.round, 1);
  });

  test('a nit pass that dropped is reviewed again, owes the pass again and gives no round back', () => {
    const d = next(looping({ state: stateOf({ cycle: 1, round: 1, verdict: 'PASS', reviewed: H1, np: 1, run: 'fix', at: NOW_S - 60 }), pr: pr(), inFlight: false, ci: green() }));
    assert.equal(d.action, 'review');
    assert.equal(d.round, 1);
    assert.equal(state(d).np, 0);
  });

  test("a person's answer to a question asked by the nit pass resumes the nit pass, not a blocking round", () => {
    const asked = next(looping({ state: stateOf({ cycle: 1, round: 1, verdict: 'PASS', reviewed: H1, np: 1, run: 'fix', at: NOW_S - 60 }), pr: pr(), question: 'rename to what?', completed: 'fix' }));
    assert.equal(asked.action, 'needs_human');
    assert.equal(state(asked).resume, 'fix');
    const d = next(snap({ ticket: { status: 'needs-human' }, state: asked.state, pr: pr(), answer: 'rename to y', ci: green() }));
    assert.equal(d.action, 'fix');
    assert.equal(d.nitPass, true);
    assert.equal(d.round, 0);
    assert.equal(d.answer, 'rename to y');
  });

  test('a new cycle (a person answered, or "address the review") owes a fresh nit pass', () => {
    const body = stateOf({ cycle: 1, round: 2, verdict: 'PASS', reviewed: H1, np: 2, resume: 'review' });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr(), answer: 'go on', ci: green() }));
    assert.equal(d.cycle, 2);
    assert.equal(state(d).np, 0);
    const ar = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ cycle: 1, round: 2, verdict: 'PASS', reviewed: H1, np: 2, end: 'handoff' }), pr: pr(), addressReview: 'msg-1' }));
    assert.equal(ar.action, 'fix');
    assert.equal(state(ar).np, 0);
  });
});

describe('CI that fails', () => {
  const rerun = { ...config, ciRerun: true };
  const failing = (extra = {}, ci = {}) =>
    reviewing({ state: stateOf({ cycle: 1, round: 1, verdict: 'PASS', reviewed: H1, ...extra.state }), pr: pr(), ci: { status: 'failure', head: H1, logsReadable: true, url: 'https://ci/1', ...ci }, ...extra.rest });

  test('with ciRerun off (the default) a failure with something to fix goes straight to a fixer', () => {
    const d = next(failing());
    assert.equal(d.action, 'fix');
    assert.equal(d.findings[0].id, 'CI-1');
  });

  test('with ciRerun on, the first decision is rerun_ci: nothing dispatched, the head is recorded, the PR is in plan.watch', () => {
    const d = decide(failing(), rerun);
    assert.equal(d.action, 'rerun_ci');
    assert.equal(d.terminal, false);
    assert.equal(d.waitingOnCi, true);
    assert.equal(d.ciUrl, 'https://ci/1');
    assert.equal(d.setStatus, null);
    assert.equal(d.round, 1, 'charges no round');
    assert.equal(state(d).rr, H1);
    assert.equal(state(d).at, 0);
    assert.equal(d.agent, undefined);
  });

  test('rerun_ci happens at most once per head: still failing after it goes to a fixer, a new head gets its own', () => {
    const again = decide(failing({ state: { rr: H1 } }), rerun);
    assert.equal(again.action, 'fix');
    assert.equal(again.findings[0].id, 'CI-1');
    assert.equal(again.round, 2);
    const newHead = decide(reviewing({ state: stateOf({ verdict: 'PASS', reviewed: H2, rr: H1 }), pr: pr({ head: H2 }), ci: { status: 'failure', head: H2, logsReadable: true } }), rerun);
    assert.equal(newHead.action, 'rerun_ci');
    assert.equal(state(newHead).rr, H2);
  });

  test('after the re-run, pending CI just waits', () => {
    const rerunning = decide(failing(), rerun);
    const d = decide(reviewing({ state: rerunning.state, pr: pr(), ci: { status: 'pending', head: H1 } }), rerun);
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnCi, true);
  });

  test('nothing to fix, with the re-run off, asks a person to re-run it', () => {
    const d = next(failing({}, { nothingToFix: true, nothingToFixReason: 'exit code 137' }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, 'needs-human');
    assert.match(d.question, /CI failed on a1a1a1a and the log shows nothing to fix \(exit code 137\)\. Please re-run it/);
    assert.equal(state(d).resume, 'review');
    assert.equal(d.ciUrl, 'https://ci/1');
    assert.equal(d.round, 1);
  });

  test('nothing to fix with the re-run on: re-run first, and only when it fails again is it raised to a person', () => {
    const first = decide(failing({}, { nothingToFix: true }), rerun);
    assert.equal(first.action, 'rerun_ci');
    const second = decide(failing({ state: { rr: H1 } }, { nothingToFix: true }), rerun);
    assert.equal(second.action, 'needs_human');
    assert.doesNotMatch(second.question, /\(\)/);
  });

  test('a person re-ran it and replies: the loop goes on from CI on the same head, without re-running again', () => {
    const asked = decide(failing({ state: { rr: H1 } }, { nothingToFix: true }), rerun);
    const waiting = decide(snap({ ticket: { status: 'needs-human' }, state: asked.state, pr: pr(), answer: 'continue', ci: { status: 'pending', head: H1 } }), rerun);
    assert.equal(waiting.action, 'wait');
    assert.equal(waiting.waitingOnCi, true);
    const green1 = decide(snap({ ticket: { status: 'needs-human' }, state: asked.state, pr: pr(), answer: 'continue', ci: green() }), rerun);
    assert.equal(green1.action, 'handoff');
  });

  test('nothingToFix only matters for a failing CI, and unreadable logs still ask what is failing', () => {
    assert.equal(next(failing({}, { status: 'success', nothingToFix: true })).action, 'handoff');
    const unreadable = next(failing({}, { logsReadable: false }));
    assert.equal(unreadable.action, 'needs_human');
    assert.match(unreadable.question, /can't read the logs/);
  });
});

describe('questions and needs-human', () => {
  test('a blocked subagent sends the ticket to a person and remembers where to resume', () => {
    for (const [stage, resume, completed] of [['building', 'build', 'build'], ['in-review-loop-1', 'review', 'review'], ['in-review-loop-2', 'fix', 'fix']]) {
      const d = next(snap({ ticket: { status: stage }, pr: stage === 'building' ? null : pr(), question: 'Which table?', completed }));
      assert.equal(d.action, 'needs_human');
      assert.equal(d.setStatus, 'needs-human');
      assert.equal(d.question, 'Which table?');
      assert.equal(state(d).resume, resume);
      assert.equal(state(d).asked, fingerprint('Which table?'));
    }
  });

  test('a question before anything started still resumes at build', () => {
    const d = next(snap({ question: 'Which repo?' }));
    assert.equal(d.action, 'needs_human');
    assert.equal(state(d).resume, 'build');
  });

  test('with no question pending, the reason says what it waits on (T-6880); with one, the wording is kept', () => {
    const none = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ cycle: 1, round: 1, resume: 'fix' }), pr: pr() }));
    assert.equal(none.action, 'needs_human');
    assert.equal(none.question, null);
    assert.equal(none.reason, 'status is needs-human and no question is pending: set it to ready to continue, or tell me what to do');
    const asked = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ cycle: 1, round: 1, resume: 'fix' }), pr: pr(), question: 'Which table?' }));
    assert.equal(asked.reason, 'waiting for a person to answer in the thread');
    assert.equal(asked.question, 'Which table?');
    const posted = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ cycle: 1, round: 1, resume: 'fix', asked: fingerprint('q') }), pr: pr() }));
    assert.match(posted.reason, /^waiting for a person to answer in the thread/);
    assert.equal(posted.question, null);
  });

  test('stays at needs-human until he answers', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ resume: 'fix' }), pr: pr(), question: 'Which table?' }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, null);
    assert.equal(state(d).resume, 'fix');
  });

  test("a person's answer resumes in a new cycle with a fresh cap on loop 1, passing the answer on", () => {
    const body = stateOf({ cycle: 1, round: 3, verdict: 'FAIL', reviewed: H1, resume: 'fix', asked: fingerprint('How?') });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr(), answer: 'Use the users table' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.setStatus, 'in-review-loop-1');
    assert.equal(d.cycle, 2);
    assert.equal(d.round, 1);
    assert.equal(d.answer, 'Use the users table');
    assert.deepEqual(d.findings, []);
    assert.equal(state(d).resume, null);
    assert.equal(state(d).asked, null);
    assert.equal(state(d).answered, fingerprint('How?'));
  });

  test('a stale question re-sent after a person answered it does not re-trigger needs-human', () => {
    const body = stateOf({ cycle: 2, round: 1, verdict: 'FAIL', reviewed: H1, answered: fingerprint('Which table?') });
    const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: body, pr: pr({ head: H2 }), question: 'Which table?' }));
    assert.equal(d.action, 'review');
  });

  test('a new question after an answer still goes to a person', () => {
    const body = stateOf({ cycle: 2, round: 1, answered: fingerprint('Which table?') });
    assert.equal(next(snap({ ticket: { status: 'in-review-loop-1' }, state: body, pr: pr(), question: 'Which column?' })).action, 'needs_human');
  });

  test('an answer resuming review re-uses a recorded verdict', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ verdict: 'PASS', reviewed: H1, resume: 'review' }), pr: pr(), ci: green(), answer: 'CI fixed' }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.setStatus, null);
    assert.equal(state(d).end, 'handoff');
    assert.equal(d.state.reason, 'ready to merge, review passed, CI green');
  });

  test('an answer with no PR resumes the build', () => {
    const d = next(snap({ ticket: { status: 'needs-human', state: PAUSED }, answer: 'Use repo X' }));
    assert.equal(d.action, 'build');
    assert.equal(d.setStatus, 'building');
    assert.equal(d.cycle, 1);
  });

  test('a closed PR goes to a person and offers the overrides', () => {
    const d = next(snap({ ticket: { status: 'in-review-loop-1' }, pr: pr({ state: 'closed' }) }));
    assert.equal(d.action, 'needs_human');
    assert.match(d.question, /retry/);
  });

  describe('answer overrides', () => {
    const noCi = () => pr({ pushedAt: '2026-11-05T11:00:00Z' });
    const noCiState = stateOf({ verdict: 'PASS', reviewed: H1, resume: 'review' });

    test('handoff overrides a needs-human for missing CI', () => {
      const d = next(snap({ ticket: { status: 'needs-human' }, state: noCiState, pr: noCi(), answer: { text: 'CI is not set up for this repo', override: 'handoff' } }));
      assert.equal(d.action, 'handoff');
      assert.equal(d.setStatus, null);
      assert.equal(state(d).end, 'handoff');
      assert.equal(d.state.reason, "ready to merge, handed off at a person's request");
      assert.equal(d.markReady, true);
      const automated = next(snap({ ticket: { status: 'needs-human' }, state: noCiState, pr: noCi(), answer: { text: 'no CI', override: 'handoff' } }));
    });

    test('a plain answer on a paused review with still no CI checks hands off with the no-CI reason', () => {
      const d = next(snap({ ticket: { status: 'needs-human' }, state: noCiState, pr: noCi(), answer: 'try again' }));
      assert.equal(d.action, 'handoff');
      assert.match(d.state.reason, /no CI checks reported after 10 minutes/);
    });

    test('a plain answer on a closed PR asks again', () => {
      assert.equal(next(snap({ ticket: { status: 'needs-human' }, pr: pr({ state: 'closed' }), answer: 'hmm' })).action, 'needs_human');
    });

    test('retry on a closed PR rebuilds on the ticket branch', () => {
      const d = next(snap({ ticket: { status: 'needs-human' }, pr: pr({ state: 'closed' }), answer: { override: 'retry' } }));
      assert.equal(d.action, 'build');
      assert.equal(d.setStatus, 'building');
      assert.equal(d.branch, BRANCH);
      const later = next(snap({ ticket: { status: 'building' }, pr: pr({ state: 'closed' }) }));
      assert.equal(later.action, 'build');
    });

    test('skip takes the ticket out of the loop durably', () => {
      const d = next(snap({ ticket: { status: 'needs-human' }, pr: pr({ state: 'closed' }), answer: { override: 'skip' } }));
      assert.equal(d.action, 'skip');
      assert.equal(d.terminal, true);
      assert.equal(d.setStatus, null);
      assert.equal(state(d).end, 'skip');
      assert.equal(d.state.reason, "dropped from the loop at a person's request");
      const later = next(snap({ ticket: { status: 'needs-human', state: d.state }, state: d.state, pr: pr({ state: 'closed' }), answer: 'hmm' }));
      assert.equal(later.action, 'skip');
      assert.equal(later.state, null);
      const restarted = next(snap({ ticket: { status: 'ready', state: d.state }, state: d.state, pr: pr({ state: 'closed' }) }));
      assert.equal(restarted.action, 'needs_human');
      assert.equal(state(restarted).end, null);
    });

    test('handoff without an open PR asks again', () => {
      assert.equal(next(snap({ ticket: { status: 'needs-human', state: PAUSED }, answer: { override: 'handoff' } })).action, 'needs_human');
    });

    test('rejects an unknown override', () => {
      assert.throws(() => next(snap({ ticket: { status: 'needs-human' }, answer: { override: 'merge' } })), /override/);
    });
  });
});

describe('hand-off and "address the review"', () => {
  test('handed-off is terminal and changes nothing', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ end: 'handoff', round: 2, verdict: 'PASS', reviewed: H1 }), pr: pr({ draft: false }) }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.terminal, true);
    assert.equal(d.setStatus, null);
    assert.equal(d.markReady, false);
  });

  test('handed-off does not fight a person moving the status once the PR is ready', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: HANDED, pr: pr({ draft: false }) }));
  });

  test('markReady only on the hand-off transition, never on a later handed-off tick', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: HANDED, pr: pr({ draft: true }) }));
    assert.equal(d.markReady, false);
  });

  test('"address the review" from handed-off starts a new cycle at fix and remembers the request', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ end: 'handoff', cycle: 1, round: 2, verdict: 'PASS', reviewed: H1 }), pr: pr(), addressReview: 'msg-1' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.setStatus, 'in-review-loop-1');
    assert.equal(d.addressReview, true);
    assert.equal(d.cycle, 2);
    assert.equal(d.round, 1);
    assert.equal(state(d).ar, fingerprint('msg-1'));
  });

  test('the same "address the review" request never bumps the cycle twice', () => {
    const body = stateOf({ cycle: 2, round: 1, verdict: 'PASS', reviewed: H2, ar: fingerprint('msg-1'), end: 'handoff' });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ head: H2, draft: false }), addressReview: 'msg-1' }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.cycle, 2);
    const again = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ head: H2, draft: false }), addressReview: 'msg-2' }));
    assert.equal(again.action, 'fix');
    assert.equal(again.cycle, 3);
  });

  test('"address the review" must name a person\'s request', () => {
    assert.throws(() => next(snap({ ticket: { status: 'needs-human' }, state: HANDED, pr: pr(), addressReview: true })), /addressReview/);
  });

  test('"address the review" from needs-human after the cap resets the cap', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ cycle: 1, round: 3, verdict: 'FAIL', reviewed: H1, resume: 'fix' }), pr: pr(), addressReview: 'msg-1' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.cycle, 2);
    assert.equal(d.round, 1);
    const after = next(reviewing({ state: d.state, pr: pr({ head: H2 }), review: review(FAIL_TEXT, H2) }));
    assert.equal(after.action, 'fix');
    assert.equal(after.round, 2);
  });

  test('"address the review" mid-loop is ignored', () => {
    const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stateOf({ reviewed: H1, verdict: 'FAIL', round: 1 }), pr: pr({ head: H2 }), addressReview: 'msg-1' }));
    assert.equal(d.action, 'review');
    assert.equal(d.cycle, 1);
  });

  describe('the monitor: people\'s pending PR comments (addressReview with source "monitor")', () => {
    const handed = stateOf({ end: 'handoff', cycle: 1, round: 2, verdict: 'PASS', reviewed: H1 });
    const monitor = (extra = {}, over = {}) =>
      snap({ ticket: { status: 'needs-human' }, state: handed, pr: pr({ draft: false }), addressReview: { id: '11,12', source: 'monitor', urls: ['https://github.com/o/r/pull/7#discussion_r11'] }, ...over, ...extra });

    test('starts a new cycle at a fix, counts it in fb and leaves the round cap whole', () => {
      const d = next(monitor());
      assert.equal(d.action, 'fix');
      assert.equal(d.addressReview, true);
      assert.equal(d.feedbackPass, 1);
      assert.equal(d.cycle, 2);
      assert.equal(d.round, 0);
      assert.equal(d.setStatus, 'in-review-loop-1');
      assert.equal(state(d).fb, 1);
      assert.equal(state(d).ar, fingerprint('11,12'));
      assert.deepEqual(d.agent, config.fixer);
      // the fix is reviewed, and a failing review still has all of maxRounds
      const back = next(snap({ ticket: { status: 'in-review-loop-1' }, state: d.state, pr: pr({ head: H2 }), completed: 'fix' }));
      assert.equal(back.action, 'review');
      const failed = next(snap({ ticket: { status: 'in-review-loop-1' }, state: back.state, pr: pr({ head: H2 }), review: review(FAIL_TEXT, H2) }));
      assert.equal(failed.action, 'fix');
      assert.equal(failed.round, 1);
      assert.equal(state(failed).fb, 1);
    });

    test('keeps the count across cycles: the fourth pass goes to a person with the comment URLs and no code change', () => {
      const three = stateOf({ end: 'handoff', cycle: 4, round: 0, verdict: 'PASS', reviewed: H1, fb: 3 });
      const d = next(monitor({}, { state: three }));
      assert.equal(d.action, 'needs_human');
      assert.equal(d.askHuman, true);
      assert.equal(d.setStatus, null);
      assert.equal(d.agent, undefined);
      assert.match(d.state.reason, /^feedback fix cap \(3\) reached; new comments: https:\/\/github\.com\/o\/r\/pull\/7#discussion_r11$/);
      assert.match(d.question, /discussion_r11/);
      assert.equal(state(d).fb, 3);
      assert.equal(state(d).resume, 'fix');
      assert.equal(state(d).end, null);
    });

    test('the cap is the config value', () => {
      const capped = { ...config, maxFeedbackFixes: 1 };
      const once = decide(monitor(), capped);
      assert.equal(once.action, 'fix');
      const twice = decide(monitor({}, { state: once.state, addressReview: { id: '13', source: 'monitor' } }), capped);
      assert.equal(twice.action, 'needs_human');
    });

    test('the same batch still pending after its pass goes to a person with the comment URLs, and starts no other pass', () => {
      const body = stateOf({ cycle: 2, round: 0, verdict: 'PASS', reviewed: H1, ar: fingerprint('11,12'), fb: 1, end: 'handoff' });
      const d = next(monitor({}, { state: body }));
      assert.equal(d.action, 'needs_human');
      assert.equal(d.askHuman, true);
      assert.equal(d.agent, undefined);
      assert.equal(d.setStatus, null);
      assert.match(d.state.reason, /^feedback fix pushed but these comments are still unanswered: https:\/\/github\.com\/o\/r\/pull\/7#discussion_r11$/);
      assert.match(d.question, /still unanswered/);
      assert.equal(state(d).fb, 1, 'no pass started, none given back');
      assert.equal(state(d).ar, fingerprint('11,12'));
      assert.equal(state(d).resume, 'fix');
      assert.equal(state(d).end, null);
      // parked on a question now: the monitor leaves it alone until a person answers
      const parked = next(monitor({}, { ticket: { status: 'needs-human' }, state: d.state }));
      assert.equal(parked.action, 'needs_human');
      assert.equal(parked.askHuman, false);
      assert.equal(state(parked).fb, 1);
    });

    test('a person\'s own "address the review" is not counted or capped', () => {
      const three = stateOf({ end: 'handoff', cycle: 4, round: 0, verdict: 'PASS', reviewed: H1, fb: 3 });
      const d = next(snap({ ticket: { status: 'needs-human' }, state: three, pr: pr({ draft: false }), addressReview: 'msg-1' }));
      assert.equal(d.action, 'fix');
      assert.equal(d.round, 1);
      assert.equal(d.feedbackPass, undefined);
      assert.equal(state(d).fb, 3);
    });

    test('is ignored while the PR is in the loop or paused on a question', () => {
      const mid = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stateOf({ reviewed: H1, verdict: 'FAIL', round: 1 }), pr: pr({ head: H2 }), addressReview: { id: 'x', source: 'monitor' } }));
      assert.equal(mid.action, 'review');
      const paused = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ cycle: 1, round: 3, verdict: 'FAIL', reviewed: H1, resume: 'fix', asked: fingerprint('q') }), pr: pr(), addressReview: { id: 'x', source: 'monitor' } }));
      assert.equal(paused.action, 'needs_human');
      assert.equal(state(paused).fb, 0);
    });

    test('a monitor fix that dropped keeps its pass, so a fixer that keeps dropping reaches the cap and ends at a person', () => {
      let note = stateOf({ end: 'handoff', cycle: 1, round: 2, verdict: 'PASS', reviewed: H1 });
      for (let pass = 1; pass <= 3; pass += 1) {
        const started = next(monitor({}, { state: note, addressReview: { id: `batch-${pass}`, source: 'monitor', urls: ['u'] } }));
        assert.equal(started.action, 'fix', `pass ${pass}`);
        assert.equal(state(started).fb, pass);
        const dropped = next(snap({ ticket: { status: 'in-review-loop-1' }, state: started.state, pr: pr(), inFlight: false, now: '2026-11-05T12:10:00Z' }));
        assert.equal(dropped.action, 'review');
        assert.equal(state(dropped).fb, pass, 'a dropped pass stays used');
        // the re-review passes and the PR is handed off again, with the next comments pending
        // (a hand-off resets `redo`, so only the feedback cap ends this)
        const { cycle, round, fb, ar } = state(dropped);
        note = stateOf({ cycle, round, verdict: 'PASS', reviewed: H1, end: 'handoff', fb, ar });
      }
      const capped = next(monitor({}, { state: note, addressReview: { id: 'batch-4', source: 'monitor', urls: ['u'] } }));
      assert.equal(capped.action, 'needs_human');
      assert.match(capped.state.reason, /feedback fix cap \(3\) reached/);
      assert.equal(state(capped).fb, 3);
    });

    test('rejects an unknown source or a missing id', () => {
      assert.throws(() => next(monitor({}, { addressReview: { id: 'x', source: 'bot' } })), /source/);
      assert.throws(() => next(monitor({}, { addressReview: { source: 'monitor' } })), /addressReview/);
    });
  });
});

describe('input validation', () => {
  test('rejects bad snapshots', () => {
    assert.throws(() => next(null), /object/);
    assert.throws(() => next({ ticket: {} }), /ticket\.id/);
    assert.throws(() => next(snap({ pr: { state: 'open' } })), /pr\.head/);
    assert.throws(() => next(snap({ pr: pr({ state: 'weird' }) })), /pr\.state/);
    assert.throws(() => next(snap({ pr: pr({ pushedAt: 'yesterday' }) })), /pushedAt/);
    assert.throws(() => next(snap({ ci: { status: 'green' } })), /ci\.status/);
    assert.throws(() => next(snap({ completed: 'deploy' })), /completed/);
    assert.throws(() => next(snap({ blockers: [{}] })), /blocker/);
    assert.throws(() => next(snap({ ci: { status: 'pending', since: 'soon' } })), /ci\.since/);
  });
});

const at = (minutes) => new Date(Date.parse('2026-11-05T12:00:00Z') + minutes * 60_000).toISOString();
const stackBranch = 'feat/t-0-base';
const blocker = (extra = {}) => ({ id: 'T-0', status: 'needs-human', handedOff: true, branch: stackBranch, head: H3, repo: 'service-x', ...extra });

describe('loop state lives in state.json only', () => {
  test('the PR body is never read: an old body marker is ignored, the state decides', () => {
    const raw = reviewing({ state: stateOf({ cycle: 2, round: 1, verdict: 'FAIL', reviewed: H1 }), pr: pr(), review: review(FAIL_TEXT), completed: 'review' });
    raw.pr.body = '## Summary\n\n<!-- dev-loop: cycle=5 round=3 verdict=PASS reviewed=x end=handoff -->';
    const d = next(raw);
    assert.equal(d.action, 'fix');
    assert.equal(d.cycle, 2);
    assert.equal(d.round, 2);
    assert.equal(d.prBodyMarker, undefined);
    assert.deepEqual([d.state.cycle, d.state.round, d.state.verdict], [2, 2, 'FAIL']);
  });

  test('an open PR with no loop state anywhere starts a review on loop 1, whatever working status it has', () => {
    for (const label of ['ready', 'building', 'in-review-loop-1', 'in-review-loop-3']) {
      const d = next(snap({ ticket: { status: label }, state: null, pr: pr() }));
      assert.equal(d.action, 'review', label);
      assert.equal(d.setStatus, label === 'in-review-loop-1' ? null : 'in-review-loop-1', label);
      assert.equal(d.cycle, 1);
      assert.equal(d.round, 0);
    }
  });

  test('an existing open draft PR whose PR ticket is ready with every build ticket built (no notes) starts review on loop 1', () => {
    // The shape of a PR opened before the loop (e.g. service-hero-notification #267): no loop state anywhere.
    const built = (id) => ({ id, branch: `feat/${id.toLowerCase()}-part`, status: 'built', state: null });
    const d = next(snap({
      ticket: { status: 'ready', state: null },
      state: null,
      pr: pr({ draft: true }),
      buildTickets: ['T-11', 'T-12', 'T-13', 'T-14'].map(built),
    }));
    assert.equal(d.action, 'review');
    assert.notEqual(d.action, 'needs_human');
    assert.equal(d.setStatus, 'in-review-loop-1');
    assert.deepEqual(d.agent, config.reviewer);
    assert.deepEqual(d.buildTickets, ['T-11', 'T-12', 'T-13', 'T-14']);
    assert.deepEqual(d.state, { schemaVersion: 1, cycle: 1, round: 0, run: 'review', at: NOW_S });
    assert.ok(d.builds.every((b) => b.action === 'built'));
  });

  test('a handed-off PR ticket is read from its note alone', () => {
    const d = next(snap({ ticket: { status: 'needs-human', state: { cycle: 1, round: 0, end: 'handoff' } }, pr: pr() }));
    assert.equal(d.action, 'handoff');
  });

  test('a PR that just finished building starts at a review', () => {
    const d = next(snap({ ticket: { status: 'building' }, state: null, pr: pr(), completed: 'build' }));
    assert.equal(d.action, 'review');
    assert.equal(state(d).cycle, 1);
  });

  test('a PR on a non-default base whose loop state records no stack goes to a person, even fresh from the build', () => {
    const stale = next(reviewing({ pr: pr({ base: stackBranch }), blockers: [blocker()] }));
    assert.equal(stale.action, 'needs_human');
    assert.match(stale.question, /no blocker it is stacked on/);
    const fresh = next(snap({ ticket: { status: 'building' }, state: null, pr: pr({ base: stackBranch }), blockers: [blocker()], completed: 'build' }));
    assert.equal(fresh.action, 'needs_human');
  });

  test("a person's answer on an unrecorded stack adopts the blocker whose branch is the base", () => {
    const body = stateOf({ cycle: 1, round: 0, bad: 0, resume: 'review', asked: 'x' });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ base: stackBranch }), blockers: [blocker()], answer: 'keep it' }));
    assert.equal(d.action, 'review');
    assert.equal(state(d).stack, 'T-0');
    assert.equal(state(d).onto, H3);
  });

  test("a person's answer on a non-default base with no matching blocker keeps that base for good", () => {
    const body = stateOf({ cycle: 1, round: 0, bad: 0, resume: 'review' });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ base: 'release-prep' }), answer: 'keep it' }));
    assert.equal(d.action, 'review');
    assert.equal(state(d).base, 'release-prep');
    const later = next(reviewing({ state: d.state, pr: pr({ base: 'release-prep' }), now: at(120) }));
    assert.equal(later.action, 'review');
  });
});

describe('a dropped subagent: restart with a review', () => {
  const dropped = (fields, extra = {}) =>
    snap({ ticket: { status: 'in-review-loop-2' }, state: stateOf(fields), pr: pr(), inFlight: false, ...extra });

  test('whatever the state says was half done, no subagent and no result restarts with a review of the current head', () => {
    const cases = [
      { run: 'review', round: 1, at: NOW_S - 600 },
      { run: 'fix', round: 2, verdict: 'FAIL', reviewed: H1, at: NOW_S - 600 },
      { run: 'update_base', round: 1, verdict: 'PASS', reviewed: H1, at: NOW_S - 600 },
    ];
    for (const fields of cases) {
      const d = next(dropped(fields));
      assert.equal(d.action, 'review', JSON.stringify(fields));
      assert.deepEqual(d.agent, config.reviewer);
      assert.equal(d.round, 1, 'a re-review charges no round, and a dropped fix gives its round back');
      assert.equal(d.setStatus, null, 'stays on loop 2');
      assert.equal(state(d).verdict, null);
      assert.equal(state(d).redo, 1);
      assert.equal(state(d).run, 'review');
    }
  });

  test('a fixer that dropped after a partial push is restarted with a review too, round given back', () => {
    const d = next(dropped({ run: 'fix', round: 2, verdict: 'FAIL', reviewed: H1, at: NOW_S - 600 }, { pr: pr({ head: H2 }) }));
    assert.equal(d.action, 'review');
    assert.equal(d.round, 1);
  });

  test('an old stamp with inFlight omitted counts as dropped too', () => {
    const raw = dropped({ run: 'fix', round: 1, verdict: 'FAIL', reviewed: H1, at: NOW_S - 61 * 60 });
    delete raw.inFlight;
    const d = next(raw);
    assert.equal(d.action, 'review');
    assert.equal(d.round, 0);
    assert.equal(state(d).redo, 1);
  });

  test('re-dispatches without a result are counted, and the third goes to a person', () => {
    let line = stateOf({ cycle: 1, round: 2, verdict: 'FAIL', reviewed: H1, run: 'fix', at: NOW_S - 600 });
    const out = [];
    for (let i = 1; i <= 3; i += 1) {
      const d = next(snap({ ticket: { status: 'in-review-loop-2' }, state: line, pr: pr(), now: at(i * 61) }));
      out.push([d.action, state(d).redo, d.round]);
      line = d.state;
    }
    assert.deepEqual(out, [['review', 1, 1], ['review', 2, 1], ['needs_human', 0, 1]]);
    assert.equal(state(next(snap({ ticket: { status: 'in-review-loop-2' }, state: line, pr: pr() }))).resume, 'review');
  });

  test('a fixer that keeps dropping is bounded by redo and never moves the PR ticket past its loop', () => {
    let line = stateOf({ cycle: 1, round: 0 });
    let label = 'in-review-loop-1';
    const seen = [];
    let minutes = 0;
    for (let i = 0; i < 6; i += 1) {
      minutes += 61;
      // The review comes back FAIL with the same findings: the fixer pushed nothing.
      const reviewed = next(snap({ ticket: { status: label }, state: line, pr: pr(), review: review(FAIL_TEXT), completed: 'review', now: at(minutes) }));
      seen.push([reviewed.action, reviewed.round, reviewed.setStatus ?? label]);
      if (reviewed.action !== 'fix') break;
      line = reviewed.state;
      label = reviewed.setStatus ?? label;
      minutes += 61;
      // The fixer drops: nothing comes back and nothing runs.
      const restarted = next(snap({ ticket: { status: label }, state: line, pr: pr(), inFlight: false, now: at(minutes) }));
      seen.push([restarted.action, restarted.round, restarted.setStatus ?? label]);
      if (restarted.action !== 'review') break;
      line = restarted.state;
      label = restarted.setStatus ?? label;
    }
    assert.deepEqual(seen, [
      ['fix', 1, 'in-review-loop-1'],
      ['review', 0, 'in-review-loop-1'],
      ['fix', 1, 'in-review-loop-1'],
      ['review', 0, 'in-review-loop-1'],
      ['fix', 1, 'in-review-loop-1'],
      ['needs_human', 0, 'needs-human'],
    ]);
  });

  test('a returned fix resets the counter; a returned review keeps it', () => {
    const done = next(snap({ ticket: { status: 'in-review-loop-2' }, state: stateOf({ round: 1, verdict: 'FAIL', reviewed: H1, redo: 2, run: 'fix', at: NOW_S - 60 }), pr: pr({ head: H2 }), completed: 'fix' }));
    assert.equal(done.action, 'review');
    assert.equal(state(done).redo, 0);
    const back = next(reviewing({ state: stateOf({ redo: 2, run: 'review', at: NOW_S - 60 }), pr: pr(), review: review(FAIL_TEXT), completed: 'review' }));
    assert.equal(back.action, 'fix');
    assert.equal(state(back).redo, 2);
    const passed = next(reviewing({ state: stateOf({ redo: 2 }), pr: pr(), review: review(PASS_CLEAN), completed: 'review', ci: { status: 'pending', head: H1 } }));
    assert.equal(passed.action, 'wait');
    assert.equal(state(passed).redo, 0);
  });

  test('with no dispatch stamped (a queued decision), nothing dropped and nothing is counted', () => {
    const d = next(reviewing({ state: stateOf({ round: 1, redo: 1 }), pr: pr(), inFlight: false }));
    assert.equal(d.action, 'review');
    assert.equal(state(d).redo, 0);
  });

  test('maxRedispatches is configurable', () => {
    const d = decide(reviewing({ state: stateOf({ run: 'review', at: NOW_S - 600 }), pr: pr(), inFlight: false }), { ...config, maxRedispatches: 0 });
    assert.equal(d.action, 'needs_human');
  });
});

describe('in flight by dispatch time', () => {
  test('a recent dispatch recorded in the state line is in flight: nothing to apply', () => {
    const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0, bad: 0, at: NOW_S - 600 }), pr: pr() }));
    assert.equal(d.action, 'wait');
    assert.equal(d.inFlight, true);
    assert.equal(d.state, null);
    assert.equal(d.setStatus, null);
  });

  test('an old dispatch is not in flight any more', () => {
    const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0, bad: 0, at: NOW_S - 61 * 60 }), pr: pr() }));
    assert.equal(d.action, 'review');
    assert.equal(state(d).at, NOW_S);
  });

  test('the window honours config.inFlightMinutes', () => {
    const d = decide(reviewing({ state: stateOf({ at: NOW_S - 600 }), pr: pr() }), { ...config, inFlightMinutes: 5 });
    assert.equal(d.action, 'review');
  });

  test('a returned subagent is never in flight, and a non-agent decision clears the stamp', () => {
    const d = next(reviewing({ state: stateOf({ at: NOW_S - 60 }), pr: pr(), review: review(PASS_CLEAN), completed: 'review', ci: { status: 'pending', head: H1 } }));
    assert.equal(d.action, 'wait');
    assert.equal(d.inFlight, undefined);
    assert.equal(state(d).at, 0);
  });

  test('parked stages ignore the stamp', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ end: 'handoff', at: NOW_S - 60 }), pr: pr({ draft: false }) }));
    assert.equal(d.action, 'handoff');
  });
});

describe('blockers that close without merging', () => {
  test('a stacked PR whose blocker was cancelled goes to a person', () => {
    const body = stateOf({ cycle: 1, round: 0, verdict: 'PASS', reviewed: H1, bad: 0, stack: 'T-0', onto: H3, end: 'handoff' });
    for (const extra of [{ status: 'done', prState: 'closed' }, { status: 'done', prState: null }, { prState: 'closed' }]) {
      const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ base: stackBranch }), blockers: [blocker(extra)] }));
      assert.equal(d.action, 'needs_human', JSON.stringify(extra));
      assert.match(d.question, /closed without a merged PR/);
    }
  });

  test('a build blocked by a ticket closed without a merged PR goes to a person', () => {
    const d = next(snap({ blockers: [{ id: 'T-2', status: 'done' }] }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, 'needs-human');
    assert.match(d.question, /T-2/);
  });

  test("a person's answer drops the dead stack and keeps the PR's base", () => {
    const body = stateOf({ cycle: 1, round: 0, verdict: 'PASS', reviewed: H1, bad: 0, stack: 'T-0', onto: H3, resume: 'review' });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ base: stackBranch }), blockers: [blocker({ status: 'done' })], ci: green(), answer: 'fine as is' }));
    assert.notEqual(d.action, 'needs_human');
    assert.equal(state(d).stack, null);
    assert.equal(state(d).base, stackBranch);
  });
});

describe('base update races', () => {
  const stacked = stateOf({ cycle: 1, round: 0, verdict: 'PASS', reviewed: H1, stack: 'T-0', onto: H3, run: 'update_base', at: NOW_S - 60 });
  const fixingPr = () => pr({ head: H2, base: stackBranch });
  const NEWEST = 'f'.repeat(40);

  test('a finished base update records the commit it merged, not the blocker head now', () => {
    const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stacked, pr: fixingPr(), blockers: [blocker({ head: NEWEST })], completed: 'update_base', mergedFrom: 'e'.repeat(40) }));
    assert.equal(d.action, 'review');
    assert.equal(state(d).onto, 'e'.repeat(40));
    const again = next(reviewing({ state: d.state, pr: pr({ head: H2, base: stackBranch }), blockers: [blocker({ head: NEWEST })], now: at(61) }));
    assert.equal(again.action, 'update_base');
    assert.equal(again.base, stackBranch);
  });

  test('a finished base update that does not say what it merged goes to a person', () => {
    for (const blockers of [[blocker({ head: NEWEST })], [blocker({ prState: 'merged' })]]) {
      const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stacked, pr: fixingPr(), blockers, completed: 'update_base' }));
      assert.equal(d.action, 'needs_human');
      assert.match(d.question, /no merged commit/);
    }
  });

  test('no base update while the blocker may be pushing: building, or anywhere in its review-and-fix loop', () => {
    const settled = stateOf({ cycle: 1, round: 0, verdict: 'PASS', reviewed: H1, stack: 'T-0', onto: H3 });
    for (const stage of ['building', 'in-review-loop-1', 'in-review-loop-2', 'in-review-loop-3']) {
      const d = next(reviewing({ state: settled, pr: pr({ base: stackBranch }), blockers: [blocker({ head: NEWEST, status: stage, handedOff: false })], ci: green() }));
      assert.notEqual(d.action, 'update_base', stage);
    }
    const d = next(reviewing({ state: settled, pr: pr({ base: stackBranch }), blockers: [blocker({ head: NEWEST, status: 'needs-human' })], ci: green() }));
    assert.equal(d.action, 'update_base');
  });

  test('a base update that keeps dropping is capped', () => {
    const body = stateOf({ cycle: 1, round: 0, verdict: 'PASS', reviewed: H1, stack: 'T-0', onto: H3, redo: config.maxRedispatches, run: 'update_base', at: NOW_S - 600 });
    const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: body, pr: pr({ base: stackBranch }), blockers: [blocker({ prState: 'merged' })], inFlight: false }));
    assert.equal(d.action, 'needs_human');
    assert.match(d.question, /update_base subagent/);
  });
});

describe('waiting for a person to retarget', () => {
  const waiting = (extra = {}) =>
    stateOf({ cycle: 2, round: 1, verdict: 'PASS', reviewed: H1, resume: 'review', stack: 'T-0', up: H2, rt: 'main', ...extra });
  const parked = (overrides = {}) =>
    snap({ ticket: { status: 'needs-human' }, state: waiting(), pr: pr({ head: H1, base: stackBranch }), blockers: [blocker({ prState: 'merged' })], ci: green(), ...overrides });

  test('keeps waiting, without a new cycle, round or question, while the base is unchanged', () => {
    for (const answer of [undefined, 'done', { text: 'try again', override: 'retry' }]) {
      const d = next(parked({ answer }));
      assert.equal(d.action, 'retarget', JSON.stringify(answer));
      assert.equal(d.setStatus, null);
      assert.equal(d.terminal, true);
      assert.equal(d.waitingOnHuman, true);
      assert.equal(d.base, 'main');
      assert.equal(d.cycle, 2);
      assert.equal(d.round, 1);
      assert.equal(state(d).rt, 'main');
      const { reason: _reason, ...rest } = d.state;
      assert.deepEqual(rest, { schemaVersion: 1, ...waiting() });
    }
  });

  test('resumes as soon as the PR targets the new base, charging nothing', () => {
    const d = next(parked({ state: waiting(), pr: pr({ head: H2, base: 'main' }) }));
    assert.equal(d.action, 'review');
    assert.equal(d.setStatus, 'in-review-loop-2', 'one fix pass charged: the next review is loop 2');
    assert.equal(d.cycle, 2);
    assert.equal(d.round, 1);
    assert.equal(d.answer, undefined);
    const m = state(d);
    assert.equal(m.rt, null);
    assert.equal(m.stack, null);
    assert.equal(m.up, null);
    assert.equal(m.asked, null);
    assert.equal(m.resume, null);
  });

  test('a retarget onto a moved blocker resumes where it left off', () => {
    const body = stateOf({ cycle: 1, round: 0, verdict: 'PASS', reviewed: H1, bad: 0, resume: 'review', stack: 'T-0', onto: H3, rt: stackBranch });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ base: stackBranch }), blockers: [blocker()], ci: green() }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.setStatus, null);
    assert.equal(state(d).end, 'handoff');
    assert.equal(state(d).rt, null);
  });

  test('a person can still skip or hand off', () => {
    assert.equal(next(parked({ answer: { text: 'drop it', override: 'skip' } })).action, 'skip');
    const d = next(parked({ answer: { text: 'ship it', override: 'handoff' } }));
    assert.equal(d.action, 'handoff');
    assert.equal(state(d).rt, null);
  });

  test('a later question is not mistaken for a retarget wait', () => {
    const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0, rt: 'main' }), pr: pr({ base: 'main' }), question: 'which flag?', completed: 'review', review: review(PASS_CLEAN) }));
    assert.equal(d.action, 'needs_human');
    assert.equal(state(d).rt, null);
  });
});

describe("a person's answer reaches the right subagent", () => {
  test('resume=fix after the fixer pushed part of its fix fixes again with the answer (round 1), never reviews first, and keeps the answer until the fix comes back', () => {
    const body = stateOf({ cycle: 1, round: 2, verdict: 'FAIL', reviewed: H1, bad: 0, resume: 'fix' });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ head: H2 }), answer: 'do X' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.round, 1);
    assert.equal(d.cycle, 2);
    assert.equal(d.answer, 'do X');
    assert.equal(d.answerInBody, true);
    assert.deepEqual(d.findings, [], 'the brief takes the PR body Open findings');
    assert.equal(state(d).ans, 1);
    const fixed = next(snap({ ticket: { status: 'in-review-loop-1' }, state: d.state, pr: pr({ head: H3 }), completed: 'fix' }));
    assert.equal(fixed.action, 'review');
    assert.equal(fixed.answerInBody, undefined);
    assert.equal(state(fixed).ans, 0);
  });

  test('a fixer that pushes its first fix, then asks: a person answers, and the next decision is a fix with the answer, not a review (T-6880 / #267)', () => {
    const running = stateOf({ cycle: 1, round: 1, verdict: 'FAIL', reviewed: H1, run: 'fix', at: NOW_S - 600 });
    const asked = next(snap({ ticket: { status: 'in-review-loop-1' }, state: running, pr: pr({ head: H2 }), question: 'SPEC-1: which table?', completed: 'fix' }));
    assert.equal(asked.action, 'needs_human');
    assert.equal(asked.setStatus, 'needs-human');
    assert.equal(state(asked).resume, 'fix');
    const waiting = next(snap({ ticket: { status: 'needs-human' }, state: asked.state, pr: pr({ head: H2 }) }));
    assert.equal(waiting.action, 'needs_human');
    const answered = next(snap({ ticket: { status: 'needs-human' }, state: asked.state, pr: pr({ head: H2 }), answer: 'the users table' }));
    assert.equal(answered.action, 'fix');
    assert.equal(answered.answer, 'the users table');
    assert.equal(answered.setStatus, 'in-review-loop-1');
    assert.deepEqual(answered.agent, config.fixer);
    assert.equal(answered.answerConsumed, true);
    assert.equal(state(answered).resume, null);
    const done = next(snap({ ticket: { status: 'in-review-loop-1' }, state: answered.state, pr: pr({ head: H3 }), completed: 'fix' }));
    assert.equal(done.action, 'review', 'a review only follows a fixer pass that finished without a pending question');
  });

  test('a question that comes back without `completed` still resumes at the fix when the state says a fixer was running', () => {
    const running = stateOf({ cycle: 1, round: 1, verdict: 'FAIL', reviewed: H1, run: 'fix', at: NOW_S - 600 });
    const asked = next(snap({ ticket: { status: 'in-review-loop-1' }, state: running, pr: pr({ head: H2 }), question: 'which table?' }));
    assert.equal(state(asked).resume, 'fix');
    const reviewer = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 1, round: 1, run: 'review', at: NOW_S - 600 }), pr: pr(), question: 'which table?' }));
    assert.equal(state(reviewer).resume, 'review');
  });

  test('resume=fix with no new commits fixes at once with the answer, round 1', () => {
    const body = stateOf({ cycle: 1, round: 3, verdict: 'FAIL', reviewed: H1, bad: 0, resume: 'fix' });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr(), answer: 'do X' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.round, 1);
    assert.equal(d.answer, 'do X');
    assert.equal(state(d).ans, 1);
  });

  test('a re-dispatched review still carries the pending answer; a hand-off drops it', () => {
    const review1 = next(reviewing({ state: stateOf({ ans: 1 }), pr: pr() }));
    assert.equal(review1.answerInBody, true);
    const handoff = next(reviewing({ state: stateOf({ ans: 1, verdict: 'PASS', reviewed: H1 }), pr: pr(), ci: green() }));
    assert.equal(handoff.action, 'handoff');
    assert.equal(state(handoff).ans, 0);
  });

  test('"address the review" together with an answer carries the answer into the fix and records it as answered', () => {
    const asked = fingerprint('Which table?');
    const body = stateOf({ cycle: 1, round: 3, verdict: 'FAIL', reviewed: H1, bad: 0, resume: 'fix', asked });
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr(), addressReview: 'msg-9', answer: 'users table' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.addressReview, true);
    assert.equal(d.answer, 'users table');
    assert.equal(state(d).answered, asked);
    assert.equal(state(d).asked, null);
    assert.equal(state(d).ar, fingerprint('msg-9'));
  });

  test('"address the review" with a skip answer skips, and the request is not replayed later', () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, pr: pr(), addressReview: 'msg-9', answer: { override: 'skip' } }));
    assert.equal(d.action, 'skip');
    assert.equal(state(d).end, 'skip');
  });
});

describe('CI timing', () => {
  const passed = (prExtra = {}, extra = {}) => reviewing({ state: stateOf({ verdict: 'PASS', reviewed: H1 }), pr: pr({ ...prExtra }), ...extra });

  test('no CI checks and no push time is pending, not a person', () => {
    const d = next(passed({}, { ci: { status: 'none' } }));
    assert.equal(d.action, 'wait');
    assert.equal(d.waitingOnCi, true);
  });

  test('CI pending past ciPendingMinutes goes to a person; inside it waits', () => {
    const stuck = next(passed({}, { ci: { status: 'pending', head: H1, since: at(-31), url: 'https://ci/9' } }));
    assert.equal(stuck.action, 'needs_human');
    assert.match(stuck.question, /pending for over 30 minutes/);
    assert.match(stuck.question, /ci\/9/);
    assert.equal(state(stuck).resume, 'review');
    assert.equal(next(passed({}, { ci: { status: 'pending', head: H1, since: at(-29) } })).action, 'wait');
  });

  test('without ci.since the push time starts the clock; with neither it just waits', () => {
    assert.equal(next(passed({ pushedAt: at(-60) }, { ci: { status: 'pending', head: H1 } })).action, 'needs_human');
    assert.equal(next(passed({ pushedAt: at(-60) }, { ci: { status: 'success', head: H2 } })).action, 'needs_human');
    assert.equal(next(passed({}, { ci: { status: 'pending', head: H1 } })).action, 'wait');
  });

  test('ciPendingMinutes is configurable', () => {
    assert.equal(decide(passed({}, { ci: { status: 'pending', head: H1, since: at(-31) } }), { ...config, ciPendingMinutes: 90 }).action, 'wait');
  });

  test("a person's retry restarts the clock", () => {
    const body = stateOf({ verdict: 'PASS', reviewed: H1, resume: 'review' });
    const ci = { status: 'pending', head: H1, since: at(-120) };
    const d = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr(), ci, answer: { override: 'retry' } }));
    assert.equal(d.action, 'wait');
    assert.equal(d.setStatus, 'in-review-loop-1');
    assert.equal(state(d).ciw, NOW_S);
    assert.equal(next(reviewing({ state: d.state, pr: pr(), ci, now: at(20) })).action, 'wait');
    assert.equal(next(reviewing({ state: d.state, pr: pr(), ci, now: at(31) })).action, 'needs_human');
  });
});

describe('a draft ticket that waits for another PR', () => {
  const waits = (state, over = {}) => snap({ ticket: { status: 'draft' }, waitsFor: { value: 'acme/lib#12', pr: 'acme/lib#12', state }, ...over });

  test('while the PR is open it stays draft, names the PR and writes nothing', () => {
    const d = next(waits('open'));
    assert.equal(d.action, 'wait');
    assert.equal(d.setStatus, null);
    assert.equal(d.state, null);
    assert.equal(d.waitsFor, 'acme/lib#12');
    assert.equal(d.terminal, false);
    assert.match(d.reason, /acme\/lib#12/);
    assert.equal(d.askHuman, undefined);
  });

  test('once it merged the ticket is set to ready, with no message to a person', () => {
    const d = next(waits('merged'));
    assert.equal(d.setStatus, 'ready');
    assert.equal(d.promoted, true);
    assert.equal(d.question, undefined);
    assert.equal(d.askHuman, undefined);
    assert.equal(d.state, null);
    assert.match(d.reason, /acme\/lib#12.*merged/);
  });

  test('a ready ticket then builds as before', () => {
    const d = next(snap({ ticket: { status: 'ready' }, waitsFor: { value: 'acme/lib#12', pr: 'acme/lib#12', state: 'merged' } }));
    assert.equal(d.action, 'build');
  });

  test('closed without merging goes to a person with a plain question', () => {
    const d = next(waits('closed'));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, 'needs-human');
    assert.equal(d.askHuman, true);
    assert.match(d.question, /acme\/lib#12/);
    assert.match(d.question, /closed without merging/);
    assert.match(d.question, /Waits for/);
    assert.match(d.question, /ready/);
    assert.match(d.question, /skip/);
    assert.equal(state(d).end ?? null, null);
  });

  test('once at needs-human the line is ignored: the person promoting the ticket builds it', () => {
    const asked = next(waits('closed'));
    const d = next(snap({ ticket: { status: 'needs-human' }, state: asked.state, waitsFor: { value: 'acme/lib#12', pr: 'acme/lib#12', state: 'closed' }, answer: 'go ahead' }));
    assert.equal(d.action, 'build');
  });

  test('the line is ignored on every status but draft', () => {
    for (const status of ['ready', 'building', 'in-review-loop-1', 'done', 'closed']) {
      const withLine = next(snap({ ticket: { status }, pr: status === 'ready' ? null : pr(), waitsFor: { value: 'acme/lib#12', pr: 'acme/lib#12', state: 'closed' } }));
      const without = next(snap({ ticket: { status }, pr: status === 'ready' ? null : pr() }));
      assert.deepEqual(withLine, without, status);
    }
  });

  test('a malformed line is a problem naming the ticket and the line, and the ticket stays draft', () => {
    const d = next(snap({ ticket: { status: 'draft' }, waitsFor: { value: 'acme/lib 12', pr: null, state: null } }));
    assert.equal(d.setStatus, null);
    assert.equal(d.waitsFor, undefined);
    assert.equal(d.problems.length, 1);
    assert.equal(d.problems[0].ticket, 'T-1');
    assert.equal(d.problems[0].line, 'Waits for: acme/lib 12');
    assert.match(d.problems[0].reason, /owner\/repo#N/);
  });

  test('a hand-built snapshot may give the URL in pr (local snapshot never does): decided like owner/repo#N, named in the short form', () => {
    const url = 'https://github.com/Acme/Lib/pull/12';
    const urlWaits = (state) => snap({ ticket: { status: 'draft' }, waitsFor: { value: url, pr: url, state } });
    assert.equal(next(urlWaits('open')).waitsFor, 'acme/lib#12');
    assert.equal(next(urlWaits('merged')).setStatus, 'ready');
    assert.match(next(urlWaits('closed')).question, /acme\/lib#12/);
  });

  test('a malformed URL is a problem naming the ticket and the line as written', () => {
    const value = 'https://github.com/acme/lib/issues/12';
    const d = next(snap({ ticket: { status: 'draft' }, waitsFor: { value, pr: null, state: null } }));
    assert.equal(d.setStatus, null);
    assert.equal(d.waitsFor, undefined);
    assert.equal(d.problems[0].line, `Waits for: ${value}`);
    assert.match(d.problems[0].reason, /pull request URL/);
  });

  test('a PR the dispatcher could not read is a problem, and the ticket stays draft', () => {
    for (const unread of [null, undefined]) {
      const d = next(waits(unread));
      assert.equal(d.setStatus, null);
      assert.equal(d.waitsFor, undefined);
      assert.match(d.problems[0].reason, /could not read acme\/lib#12/);
      assert.equal(d.problems[0].ticket, 'T-1');
    }
  });

  test('a draft ticket with no line is skipped as before', () => {
    const d = next(snap({ ticket: { status: 'draft' }, waitsFor: null }));
    assert.equal(d.action, 'skip');
    assert.match(d.reason, /waiting for a person to set ready/);
    assert.equal(d.problems, undefined);
  });
});

describe('draft mid-loop, and what needs-human means', () => {
  test('a PR ticket put back to draft is skipped and left alone', () => {
    const d = next(snap({ ticket: { status: 'draft' }, pr: pr(), completed: 'review', review: review(FAIL_TEXT) }));
    assert.equal(d.action, 'skip');
    assert.equal(d.setStatus, null);
    assert.equal(d.state, null);
  });

  test('needs-human is read with the loop state: handed off, paused or untriaged', () => {
    const handedOff = next(snap({ ticket: { status: 'needs-human' }, state: HANDED, pr: pr({ draft: false }) }));
    assert.equal(handedOff.action, 'handoff');
    const paused = next(snap({ ticket: { status: 'needs-human' }, pr: pr() }));
    assert.equal(paused.action, 'needs_human');
    assert.equal(paused.askHuman, false);
    const pausedByState = next(snap({ ticket: { status: 'needs-human', state: PAUSED } }));
    assert.equal(pausedByState.action, 'needs_human');
    const untriaged = next(snap({ ticket: { status: 'needs-human' }, answer: 'go' }));
    assert.equal(untriaged.action, 'skip');
    assert.match(untriaged.reason, /no loop state/);
    assert.equal(untriaged.state, null);
  });
});

describe('defaultBranch', () => {
  test('is required with a PR or to build', () => {
    assert.throws(() => next(reviewing({ pr: pr(), defaultBranch: undefined })), /defaultBranch/);
    assert.throws(() => next(snap({ defaultBranch: null })), /defaultBranch/);
  });

  test('is not needed to skip or wait', () => {
    assert.equal(next(snap({ defaultBranch: null, ticket: { status: 'draft' } })).action, 'skip');
    assert.equal(next(snap({ defaultBranch: null, blockers: [{ id: 'T-0', status: 'in-review-loop-1' }] })).action, 'wait');
  });
});

describe('continue after a restart', () => {
  test('inFlight: false overrides a recent dispatch stamp and counts the re-dispatch', () => {
    const d = next(reviewing({ state: stateOf({ cycle: 1, round: 0, bad: 0, at: NOW_S - 600 }), pr: pr(), inFlight: false }));
    assert.equal(d.action, 'review');
    assert.equal(d.inFlight, undefined);
    assert.equal(state(d).redo, 1);
    assert.equal(state(d).at, NOW_S);
  });

  test('a child that finished is passed as completed and is acted on despite the stamp', () => {
    const d = next(reviewing({ state: stateOf({ at: NOW_S - 60 }), pr: pr(), completed: 'review', review: review(FAIL_TEXT), inFlight: false }));
    assert.equal(d.action, 'fix');
    assert.equal(state(d).redo, 0);
  });

  test('inFlight: true on next is a wait with nothing to apply', () => {
    const d = next(reviewing({ pr: pr(), inFlight: true }));
    assert.equal(d.action, 'wait');
    assert.equal(d.inFlight, true);
    assert.equal(d.state, null);
    assert.equal(d.state, null);
  });
});

describe('answers are consumed once', () => {
  const parkedAt = (body, extra = {}) => snap({ ticket: { status: 'needs-human' }, state: body, pr: pr(), ...extra });

  test('a resume consumes the answer', () => {
    const d = next(parkedAt(stateOf({ cycle: 1, round: 3, verdict: 'FAIL', reviewed: H1, resume: 'fix' }), { answer: 'do X' }));
    assert.equal(d.action, 'fix');
    assert.equal(d.answerConsumed, true);
    assert.equal(d.askHuman, undefined);
  });

  test('no answer: nothing consumed and a person is not asked again', () => {
    const q = 'closed?';
    const d = next(parkedAt(stateOf({ resume: 'review', asked: fingerprint(q) }), { question: q }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.answerConsumed, undefined);
    assert.equal(d.askHuman, false);
  });

  test('closed PR + plain answer: consumed, same question, a person told once; dropping the answer then asks nothing', () => {
    const closed = pr({ state: 'closed' }).url;
    const q = `${closed} for T-1 was closed without merging. Reply "retry" to rebuild it, "skip" to drop the ticket, or tell me what to do.`;
    const body = stateOf({ cycle: 1, round: 0, resume: 'review', asked: fingerprint(q) });
    const first = next(snap({ ticket: { status: 'needs-human' }, state: body, pr: pr({ state: 'closed' }), answer: 'hmm' }));
    assert.equal(first.action, 'needs_human');
    assert.equal(first.question, q);
    assert.equal(first.answerConsumed, true);
    assert.equal(first.setStatus, null);
    assert.equal(state(first).asked, fingerprint(q));
    assert.equal(first.askHuman, true);
    const after = next(snap({ ticket: { status: 'needs-human' }, state: first.state, pr: pr({ state: 'closed' }) }));
    assert.equal(after.action, 'needs_human');
    assert.equal(after.answerConsumed, undefined);
    assert.equal(after.askHuman, false);
    assert.equal(after.cycle, first.cycle);
  });

  test('a consumed answer that leads to a different question asks it', () => {
    const body = stateOf({ verdict: 'PASS', reviewed: H1, resume: 'review', asked: fingerprint('old?') });
    const d = next(parkedAt(body, { state: body, pr: pr(), ci: { status: 'failure', head: H1, logsReadable: false }, answer: 'try again' }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.answerConsumed, true);
    assert.equal(d.askHuman, true);
    assert.notEqual(state(d).asked, fingerprint('old?'));
  });

  test('a new needs-human asks; skip and handoff consume the answer', () => {
    const asked = next(reviewing({ pr: pr(), question: 'Which table?' }));
    assert.equal(asked.setStatus, 'needs-human');
    assert.equal(asked.askHuman, true);
    const skipped = next(parkedAt(stateOf({ resume: 'review' }), { answer: { override: 'skip' } }));
    assert.equal(skipped.answerConsumed, true);
    const handed = next(parkedAt(stateOf({ resume: 'review' }), { answer: { text: 'ship', override: 'handoff' } }));
    assert.equal(handed.answerConsumed, true);
  });

  test('an answer during a retarget wait is consumed without asking anew; "address the review" consumes it too', () => {
    const body = stateOf({ cycle: 2, round: 1, verdict: 'PASS', reviewed: H1, resume: 'review', stack: 'T-0', up: H2, rt: 'main' });
    const base = { ticket: { status: 'needs-human' }, state: body, pr: pr({ base: stackBranch }), blockers: [blocker({ prState: 'merged' })], ci: green() };
    const plain = next(snap({ ...base, answer: 'done' }));
    assert.equal(plain.action, 'retarget');
    assert.equal(plain.answerConsumed, true);
    assert.equal(plain.askHuman, true);
    const quiet = next(snap(base));
    assert.equal(quiet.answerConsumed, undefined);
    assert.equal(quiet.askHuman, false);
    assert.match(quiet.question, /Then reply `continue`\.$/);
    const ar = next(parkedAt(stateOf({ resume: 'fix', asked: fingerprint('q') }), { addressReview: 'msg-1', answer: 'users table' }));
    assert.equal(ar.answerConsumed, true);
  });
});

describe('stack upkeep after hand-off', () => {
  const handedOff = (blockerExtra) =>
    snap({
      ticket: { status: 'needs-human' },
      state: stateOf({ cycle: 2, round: 3, verdict: 'PASS', reviewed: H1, bad: 0, stack: 'T-0', onto: H3, end: 'handoff' }), pr: pr({ draft: false, base: stackBranch }),
      blockers: [blocker(blockerExtra)],
    });

  test('a blocker that moved starts a new cycle at round 0 and flags the update', () => {
    const d = next(handedOff({ head: H2 }));
    assert.equal(d.action, 'update_base');
    assert.equal(d.setStatus, 'in-review-loop-1');
    assert.equal(d.cycle, 3);
    assert.equal(d.round, 0);
    assert.equal(d.handoffUpdated, true);
    assert.equal(state(d).end, null);
  });

  test('a blocker that merged does the same', () => {
    const d = next(handedOff({ prState: 'merged' }));
    assert.equal(d.action, 'update_base');
    assert.equal(d.blockerMerged, true);
    assert.equal(d.cycle, 3);
    assert.equal(d.round, 0);
    assert.equal(d.handoffUpdated, true);
  });

  test('upkeep mid-loop keeps the cycle and round', () => {
    const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stateOf({ cycle: 2, round: 2, verdict: 'PASS', reviewed: H1, stack: 'T-0', onto: H3 }), pr: pr({ base: stackBranch }), blockers: [blocker({ head: H2 })], ci: green() }));
    assert.equal(d.action, 'update_base');
    assert.equal(d.cycle, 2);
    assert.equal(d.round, 2);
    assert.equal(d.handoffUpdated, undefined);
  });

  test('a fresh round cap applies after the upkeep', () => {
    const d = next(handedOff({ head: H2 }));
    const failed = next(reviewing({ state: d.state, pr: pr({ head: H2, base: stackBranch }), blockers: [blocker()], review: review(FAIL_TEXT, H2), completed: 'review' }));
    assert.equal(failed.action, 'fix');
    assert.equal(failed.round, 1);
  });
});

describe('ticket state', () => {
  test('a build re-dispatched without a PR is counted through the state and capped', () => {
    let state = null;
    const out = [];
    for (let i = 0; i < 3; i += 1) {
      const d = next(snap({ ticket: { status: 'building', state }, inFlight: false }));
      out.push([d.action, d.state]);
      state = d.state;
    }
    const asked = fingerprint('The build subagent for T-1 has been started 3 times without returning a result. Reply to try again, or tell me what to do.');
    assert.deepEqual(out, [
      ['build', { schemaVersion: 1, cycle: 1, round: 0, run: 'build', redo: 1, at: NOW_S }],
      ['build', { schemaVersion: 1, cycle: 1, round: 0, run: 'build', redo: 2, at: NOW_S }],
      ['needs_human', { schemaVersion: 1, cycle: 1, round: 0, resume: 'build', asked, reason: 'the build subagent was started 3 times without returning' }],
    ]);
  });

  test("a self-builder's dispatch stamp in the note holds it in flight with no PR yet", () => {
    const d = next(snap({ ticket: { status: 'building', state: { cycle: 1, round: 0, run: 'build', at: NOW_S - 600 } } }));
    assert.equal(d.action, 'wait');
    assert.equal(d.inFlight, true);
  });

  test('without a note a build re-dispatch is still counted once per tick, like before', () => {
    assert.equal(next(snap({ ticket: { status: 'building' } })).action, 'build');
  });

  test('a returned builder resets the count', () => {
    const d = next(snap({ ticket: { status: 'building' }, state: { cycle: 1, round: 0, run: 'build', redo: 2, at: NOW_S - 60 }, pr: pr(), completed: 'build' }));
    assert.equal(d.action, 'review');
    assert.deepEqual(d.state, { schemaVersion: 1, cycle: 1, round: 0, run: 'review', at: NOW_S });
  });

  test('the state is the whole state: unknown keys are ignored and not written back', () => {
    const state = { cycle: 2, round: 3, verdict: 'FAIL', reviewed: H1, future: '1' };
    const d = next(reviewing({ ticket: { status: 'in-review-loop-3', state }, state, pr: pr(), review: review(FAIL_TEXT), completed: 'review' }));
    assert.equal(d.cycle, 2);
    assert.equal(d.action, 'needs_human');
    assert.match(d.reason, /round cap/);
    assert.equal(d.state.future, undefined);
  });

  test('without a PR the state remembers an answered question', () => {
    const state = { cycle: 1, round: 0, redo: 0, answered: fingerprint('Which table?') };
    const d = next(snap({ ticket: { status: 'building', state }, question: 'Which table?' }));
    assert.equal(d.action, 'build');
  });

  test('skips write no note', () => {
    assert.equal(next(snap({ ticket: { status: 'draft' } })).state, null);
  });
});
