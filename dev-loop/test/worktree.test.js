import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../lib/decide.js';
import { plan } from '../lib/plan.js';
import { BRANCH, FAIL_TEXT, H1, H2, HANDED, config, green, stateOf, pr, review, snap } from './helpers.js';

const next = (s) => decide(s, config);
const PATH = '/home/harry/code/monorepo/.wt/service-x-T-1';
const present = (extra = {}) => ({ path: PATH, exists: true, branch: BRANCH, head: H1, clean: true, ...extra });
const missing = { path: PATH, exists: false };
const passed = stateOf({ verdict: 'PASS', reviewed: H1 });
const handedOff = stateOf({ verdict: 'PASS', reviewed: H1, end: 'handoff' });
const handoff = (worktree, extra = {}) =>
  snap({ ticket: { status: 'in-review-loop-1' }, state: passed, pr: pr(), ci: green(), worktree, ...extra });
const parked = (worktree, extra = {}) =>
  snap({ ticket: { status: 'needs-human' }, state: handedOff, pr: pr({ draft: false }), worktree, ...extra });

describe('worktree clean-up at hand-off', () => {
  test('removes a clean, fully pushed worktree and its local branch on the hand-off tick', () => {
    const d = next(handoff(present()));
    assert.equal(d.action, 'handoff');
    assert.equal(d.setStatus, 'needs-human');
    assert.deepEqual(d.removeWorktree, { path: PATH, branch: BRANCH, repo: 'service-x' });
    assert.equal(d.keepWorktree, undefined);
  });

  test('a worktree left behind on an earlier hand-off is removed on a later handed-off tick', () => {
    const d = next(parked(present()));
    assert.equal(d.action, 'handoff');
    assert.deepEqual(d.removeWorktree, { path: PATH, branch: BRANCH, repo: 'service-x' });
  });

  test("a person's handoff override removes the worktree too when it is safe", () => {
    const d = next(snap({ ticket: { status: 'needs-human' }, state: stateOf({ resume: 'review' }), pr: pr(), answer: { text: 'ship it', override: 'handoff' }, worktree: present() }));
    assert.equal(d.action, 'handoff');
    assert.deepEqual(d.removeWorktree, { path: PATH, branch: BRANCH, repo: 'service-x' });
  });

  test('SHAs match by prefix', () => {
    assert.ok(next(handoff(present({ head: H1.slice(0, 12) }))).removeWorktree);
  });

  test('keeps a worktree with uncommitted or untracked changes and says why', () => {
    const d = next(handoff(present({ clean: false })));
    assert.equal(d.removeWorktree, undefined);
    assert.equal(d.keepWorktree.path, PATH);
    assert.match(d.keepWorktree.reason, /uncommitted or untracked/);
  });

  test('keeps a worktree whose HEAD is not the PR head', () => {
    const d = next(handoff(present({ head: H2 })));
    assert.equal(d.removeWorktree, undefined);
    assert.match(d.keepWorktree.reason, new RegExp(`${H2}.*${H1}`));
  });

  test('keeps a worktree on another branch, or detached', () => {
    for (const branch of ['someone/else', null]) {
      const d = next(handoff(present({ branch })));
      assert.equal(d.removeWorktree, undefined);
      assert.match(d.keepWorktree.reason, new RegExp(BRANCH));
    }
  });

  test('fails closed when the worktree state is incomplete', () => {
    for (const gap of [{ clean: undefined }, { head: undefined }, { branch: undefined }]) {
      const d = next(handoff(present(gap)));
      assert.equal(d.removeWorktree, undefined);
      assert.ok(d.keepWorktree.reason);
    }
  });

  test('says nothing when the worktree is already gone or was not checked', () => {
    for (const worktree of [missing, undefined, null]) {
      const d = next(handoff(worktree));
      assert.equal(d.action, 'handoff');
      assert.equal(d.removeWorktree, undefined);
      assert.equal(d.keepWorktree, undefined);
    }
  });

  test('never removes mid-loop or at needs-human', () => {
    const cases = [
      snap({ ticket: { status: 'building' }, worktree: present() }),
      snap({ ticket: { status: 'building' }, pr: pr(), completed: 'build', worktree: present() }),
      snap({ ticket: { status: 'in-review-loop-1' }, pr: pr(), review: review(FAIL_TEXT), completed: 'review', worktree: present() }),
      snap({ ticket: { status: 'in-review-loop-1' }, state: stateOf({ verdict: 'FAIL', reviewed: H1, round: 1 }), pr: pr({ head: H2 }), completed: 'fix', worktree: present({ head: H2 }) }),
      snap({ ticket: { status: 'in-review-loop-1' }, state: passed, pr: pr(), ci: { status: 'pending', head: H1 }, worktree: present() }),
      snap({ ticket: { status: 'needs-human' }, state: stateOf({ resume: 'fix' }), pr: pr(), worktree: present() }),
      snap({ ticket: { status: 'in-review-loop-1' }, pr: pr(), question: 'which table?', worktree: present() }),
    ];
    for (const s of cases) {
      const d = next(s);
      assert.notEqual(d.action, 'handoff');
      assert.equal(d.removeWorktree, undefined);
      assert.equal(d.keepWorktree, undefined);
    }
  });

  test('a ticket in flight gets no worktree action', () => {
    const d = next(parked(present(), { inFlight: true }));
    assert.equal(d.removeWorktree, undefined);
  });
});

describe('worktree recreated on demand', () => {
  test('"address the review" on a handed-off PR recreates the missing worktree from the PR branch', () => {
    const d = next(parked(missing, { addressReview: 'msg-1' }));
    assert.equal(d.action, 'fix');
    assert.deepEqual(d.recreateWorktree, { path: PATH, branch: BRANCH, from: `origin/${BRANCH}`, repo: 'service-x' });
  });

  test('stack upkeep after hand-off recreates it for the base update', () => {
    const body = stateOf({ verdict: 'PASS', reviewed: H1, stack: 'T-0', onto: H2, end: 'handoff' });
    const d = next(
      snap({
        ticket: { status: 'needs-human' },
        state: body, pr: pr({ draft: false, base: 'feat/t-0-base' }),
        blockers: [{ id: 'T-0', status: 'needs-human', handedOff: true, repo: 'service-x', prState: 'merged', branch: 'feat/t-0-base', head: H2 }],
        worktree: missing,
      }),
    );
    assert.equal(d.action, 'update_base');
    assert.equal(d.recreateWorktree.from, `origin/${BRANCH}`);
  });

  test('a review or fix after a restart recreates it', () => {
    const r = next(snap({ ticket: { status: 'building' }, pr: pr(), completed: 'build', worktree: missing }));
    assert.equal(r.action, 'review');
    assert.ok(r.recreateWorktree);
    const f = next(snap({ ticket: { status: 'in-review-loop-1' }, pr: pr(), review: review(FAIL_TEXT), completed: 'review', worktree: missing }));
    assert.equal(f.action, 'fix');
    assert.ok(f.recreateWorktree);
  });

  test('an existing or unchecked worktree is not recreated', () => {
    for (const worktree of [present(), undefined]) {
      const d = next(parked(worktree, { addressReview: 'msg-1' }));
      assert.equal(d.action, 'fix');
      assert.equal(d.recreateWorktree, undefined);
    }
  });

  test('a build creates its own worktree, so it gets no recreate action', () => {
    const d = next(snap({ worktree: missing }));
    assert.equal(d.action, 'build');
    assert.equal(d.recreateWorktree, undefined);
  });

  test('a queued agent decision recreates nothing until it is dispatched', () => {
    const busy = ['A', 'B', 'C'].map((id) => snap({ ticket: { id }, inFlight: true }));
    const waiting = snap({ ticket: { id: 'D', status: 'needs-human' }, state: handedOff, pr: pr({ draft: false }), addressReview: 'msg-1', worktree: missing });
    const d = plan([...busy, waiting], config).decisions[3];
    assert.equal(d.action, 'fix');
    assert.equal(d.queued, true);
    assert.equal(d.recreateWorktree, undefined);
  });
});

describe('a worktree that is not at the PR head blocks agent work', () => {
  const stale = present({ head: H2 });

  test('"address the review" on a half-recreated worktree asks a person instead of dispatching the fix', () => {
    const d = next(parked(stale, { addressReview: 'msg-1' }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.setStatus, null);
    assert.equal(d.askHuman, true);
    assert.match(d.state.reason, /^fix not dispatched/);
    assert.equal(d.state.end, undefined);
    assert.match(d.question, new RegExp(`${PATH}[\\s\\S]*${H2}[\\s\\S]*${H1}`));
    assert.equal(d.agent, undefined);
    assert.equal(d.recreateWorktree, undefined);
    assert.equal(d.state.resume, 'fix');
    assert.equal(d.state.at, undefined);
  });

  test('a review, fix or base update is not dispatched on a stale or unknown HEAD', () => {
    const body = stateOf({ verdict: 'PASS', reviewed: H1, stack: 'T-0', onto: H2, end: 'handoff' });
    const cases = [
      [snap({ ticket: { status: 'building' }, pr: pr(), completed: 'build', worktree: stale }), 'review'],
      [snap({ ticket: { status: 'in-review-loop-1' }, pr: pr(), review: review(FAIL_TEXT), completed: 'review', worktree: stale }), 'fix'],
      [
        snap({
          ticket: { status: 'needs-human' },
          state: body, pr: pr({ draft: false, base: 'feat/t-0-base' }),
          blockers: [{ id: 'T-0', status: 'needs-human', handedOff: true, repo: 'service-x', prState: 'merged', branch: 'feat/t-0-base', head: H2 }],
          worktree: stale,
        }),
        'review',
      ],
      [snap({ ticket: { status: 'building' }, pr: pr(), completed: 'build', worktree: present({ head: undefined }) }), 'review'],
    ];
    for (const [s, resume] of cases) {
      const d = next(s);
      assert.equal(d.action, 'needs_human');
      assert.equal(d.state.resume, resume);
    }
  });

  test('a fixer that pushed leaves the worktree at the new PR head, so the review goes ahead', () => {
    const d = next(snap({ ticket: { status: 'in-review-loop-1' }, state: stateOf({ verdict: 'FAIL', reviewed: H1, round: 1 }), pr: pr({ head: H2 }), completed: 'fix', worktree: present({ head: H2 }) }));
    assert.equal(d.action, 'review');
    assert.equal(d.recreateWorktree, undefined);
  });

  test('a matching or unchecked worktree dispatches as before', () => {
    for (const worktree of [present(), present({ head: H1.slice(0, 10) }), undefined, missing]) {
      const d = next(snap({ ticket: { status: 'in-review-loop-1' }, pr: pr(), review: review(FAIL_TEXT), completed: 'review', worktree }));
      assert.equal(d.action, 'fix');
    }
  });

  test('a stale worktree does not block a hand-off; it is kept instead', () => {
    const d = next(handoff(stale));
    assert.equal(d.action, 'handoff');
    assert.ok(d.keepWorktree);
  });
});

describe('worktree actions fail closed on missing or odd data', () => {
  test('no repo: keep the worktree at hand-off instead of removing it', () => {
    const d = next(handoff(present(), { repo: undefined }));
    assert.equal(d.action, 'handoff');
    assert.equal(d.removeWorktree, undefined);
    assert.deepEqual(d.keepWorktree, { path: PATH, reason: 'repo unknown' });
  });

  test('no repo: a missing worktree is not recreated; a person is asked', () => {
    const d = next(parked(missing, { repo: undefined, addressReview: 'msg-1' }));
    assert.equal(d.action, 'needs_human');
    assert.equal(d.recreateWorktree, undefined);
    assert.match(d.question, /repo/);
  });

  test('a path outside .wt is never removed or recreated', () => {
    for (const path of ['/home/harry/code/monorepo/service-x', '/home/harry/code/monorepo/.wt', '/home/harry/code/monorepo/.wt/..', 'relative/.wt/x']) {
      const h = next(handoff(present({ path })));
      assert.equal(h.removeWorktree, undefined);
      assert.equal(h.keepWorktree.path, path);
      assert.match(h.keepWorktree.reason, /\.wt/);
      const r = next(parked({ path, exists: false }, { addressReview: 'msg-1' }));
      assert.equal(r.action, 'needs_human');
      assert.equal(r.recreateWorktree, undefined);
    }
  });
});

describe('worktree input validation', () => {
  test('needs a path and an exists flag', () => {
    assert.throws(() => next(handoff({ exists: true, clean: true, head: H1, branch: BRANCH })), /worktree\.path/);
    assert.throws(() => next(handoff({ path: PATH })), /worktree\.exists/);
    assert.throws(() => next(handoff('yes')), /worktree/);
  });
});
