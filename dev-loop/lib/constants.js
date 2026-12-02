// The status words of a ticket, the same in every project (see the local-files tracker in
// .agents/skills/setup-agent-workflow/issue-tracker-local.md). The engine reasons about these and nothing else.
export const STATUS = Object.freeze({
  DRAFT: 'draft', // not in the loop's queue: a build ticket waiting for its PR ticket's go-ahead, or a PR ticket nobody has promoted
  READY: 'ready', // PR tickets: approved to build
  BUILDING: 'building', // PR tickets and build tickets: a builder is working
  BUILT: 'built', // build tickets: built and merged into the PR branch
  LOOP_1: 'in-review-loop-1', // PR tickets: in the review-and-fix loop, loop 1 (first review and its fix pass)
  LOOP_2: 'in-review-loop-2',
  LOOP_3: 'in-review-loop-3', // its fix pass is followed by a final check review
  NEEDS_HUMAN: 'needs-human', // any: a person's turn; the loop state says why
  DONE: 'done', // finished, and for a PR ticket merged
  CLOSED: 'closed', // won't be done: closed, parked, out of scope or duplicate
});

export const STATUSES = Object.freeze(Object.values(STATUS));
export const LOOP_STATUSES = Object.freeze([STATUS.LOOP_1, STATUS.LOOP_2, STATUS.LOOP_3]);
export const MAX_LOOPS = LOOP_STATUSES.length;

// The loop status for an action, where `round` is the number of fix passes charged in this cycle after the
// decision: a fix shows the loop it belongs to (its own round), a review or base update the next loop
// (round + 1), so the final check review after the last fix stays on the last loop.
export function loopStatus(action, round) {
  const n = action === 'fix' ? round : round + 1;
  return LOOP_STATUSES[Math.min(Math.max(n, 1), MAX_LOOPS) - 1];
}

export const AGENT_ACTIONS = Object.freeze(['build', 'review', 'fix', 'update_base']);
export const CI_STATUSES = Object.freeze(['success', 'failure', 'pending', 'none']);
export const PR_STATES = Object.freeze(['open', 'closed', 'merged']);
export const OVERRIDES = Object.freeze(['handoff', 'skip', 'retry']);

export class InputError extends Error {}

// Done and closed take a ticket out of the loop whatever else it says.
export function isClosed(issue) {
  return Boolean(issue) && typeof issue === 'object' && (issue.status === STATUS.DONE || issue.status === STATUS.CLOSED);
}

// What messages call the person the loop waits on.
export const PERSON = 'a person';
