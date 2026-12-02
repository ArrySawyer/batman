import { validateConfig } from '../lib/config.js';

export const config = validateConfig({
  builder: { provider: 'claudeAgent', model: 'builder-model' },
  reviewer: { provider: 'claudeAgent', model: 'reviewer-model' },
  fixer: { provider: 'claudeAgent', model: 'fixer-model' },
  maxRounds: 3,
  maxParallel: 3,
  ciGraceMinutes: 10,
  ciPendingMinutes: 30,
  inFlightMinutes: 60,
  maxRedispatches: 2,
});

export const H1 = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
export const H2 = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
export const H3 = 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3';
export const NOW = '2026-11-05T12:00:00Z';
export const BRANCH = 'feat/t-1-add-the-thing';
export const NOW_S = Date.parse(NOW) / 1000;

// A PR ticket's loop state (its state.json) with these fields.
export function stateOf(fields) {
  return { ...fields };
}

export const FRESH = stateOf({ cycle: 1, round: 0 });

export function pr({ head = H1, draft = true, state = 'open', base = 'main', branch = BRANCH, pushedAt } = {}) {
  return { number: 7, url: 'https://github.com/o/r/pull/7', head, draft, state, base, branch, pushedAt };
}

export function green(head = H1) {
  return { status: 'success', head };
}

export function review(text, head = H1) {
  return { text, head };
}

// `state` is the PR ticket's state.json. With a PR and no `state`, the ticket gets a fresh state (cycle 1, round 0),
// as the loop writes one before any PR exists; `state: null` sends none.
export function snap(overrides = {}) {
  const { ticket, state, ...rest } = overrides;
  const own = state === undefined && rest.pr ? FRESH : state;
  const loop = own === undefined ? {} : { state: own };
  return {
    ticket: { id: 'T-1', status: 'ready', branch: BRANCH, ...loop, ...ticket },
    repo: 'service-x',
    blockers: [],
    defaultBranch: 'main',
    pr: null,
    ci: { status: 'none' },
    now: NOW,
    ...rest,
  };
}

export const PASS_TEXT = `## Standards\nfine\n\nVERDICT: PASS\n\nBlocking:\n- None\n\nNits:\n- [STD-2] rename x\n`;
export const PASS_CLEAN = `VERDICT: PASS\n\nBlocking:\n- None\n\nNits:\n- None\n`;
export const FAIL_TEXT = `VERDICT: FAIL\n\nBlocking:\n- [SPEC-1] missing validation\n\nNits:\n- None\n`;
export const HANDED = { cycle: 1, round: 0, end: 'handoff' };
