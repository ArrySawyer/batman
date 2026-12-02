// Build tickets: the sub-issues of a PR ticket, each built by one builder in its own worktree and branch,
// then merged by that builder into the PR branch. A build ticket's state is its status plus its entry in the PR
// ticket's `state.json` (re-dispatches, dispatch stamp, questions, the commit it was built into, whether a person
// dropped it, and why it needs one).
import { InputError, LOOP_STATUSES, PERSON, STATUS, STATUSES, isClosed } from './constants.js';
import { cyclicIds } from './graph.js';
import { fingerprint, freshBuildState, parseBuildState, serializeBuildState } from './state.js';
import { finishedWorktree, normalizeAnswer, normalizeWorktree, oneLine, seconds, str } from './util.js';

const PR_ONLY_STATUSES = LOOP_STATUSES;

export function normalizeBuildTicket(raw, prId) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id === '') {
    throw new InputError('every build ticket needs an id');
  }
  const name = `buildTickets[${raw.id}]`;
  if (raw.id === prId) throw new InputError(`${name} is the PR ticket itself`);
  const status = str(raw.status);
  if (status !== null && !STATUSES.includes(status)) {
    throw new InputError(`${name}.status "${status}" is not a status; the statuses are ${STATUSES.join(', ')}`);
  }
  const completed = raw.completed ?? null;
  if (completed !== null && completed !== 'build') throw new InputError(`${name}.completed must be "build" or null`);
  return {
    id: raw.id,
    branch: str(raw.branch),
    status,
    closed: isClosed(raw),
    state: raw.state ?? null,
    blockedBy: Array.isArray(raw.blockedBy) ? raw.blockedBy.filter((id) => typeof id === 'string' && id !== '') : [],
    worktree: normalizeWorktree(raw.worktree, `${name}.worktree`),
    inFlight: raw.inFlight === true ? true : raw.inFlight === false ? false : null,
    completed,
    pushed: str(raw.pushed),
    question: str(raw.question),
    answer: normalizeAnswer(raw.answer, `${name}.answer`),
  };
}

function stateOf(b) {
  const parsed = parseBuildState(b.state);
  return { note: { ...(parsed ?? freshBuildState()) }, hasState: parsed !== null };
}

// Built now: in the `built` role, or its builder returned this tick having pushed it into the PR branch.
function builtNow(b) {
  if (b.closed) return false;
  if (b.status === STATUS.BUILT) return true;
  return b.status === STATUS.BUILDING && b.completed === 'build' && b.pushed !== null && b.question === null && b.inFlight !== true;
}

function dropped(b) {
  return b.status === STATUS.NEEDS_HUMAN && parseBuildState(b.state)?.end === 'skip';
}

// Dropped already, or the person's "skip" on it is consumed this tick.
function droppedNow(b) {
  return dropped(b) || (b.status === STATUS.NEEDS_HUMAN && b.answer?.override === 'skip' && parseBuildState(b.state) !== null);
}

// Build tickets that still have to be built before the PR can be reviewed.
export function unbuilt(buildTickets) {
  return buildTickets.filter((b) => !b.closed && !dropped(b) && !builtNow(b)).map((b) => b.id);
}

function wait(reason, extra = {}) {
  return { action: 'wait', reason, setStatus: null, waitingOn: [], waitingOnHuman: false, ...extra };
}

function needsHuman(n, reason, question) {
  const q = question ?? reason;
  n.asked = fingerprint(q);
  return { action: 'needs_human', reason, setStatus: STATUS.NEEDS_HUMAN, terminal: true, question: q, track: true };
}

// The wait on unfinished sibling build tickets (or a blocking cycle, marked `cycle`), or null. A closed, built or
// dropped sibling no longer blocks.
function blockedBy(b, ctx, get) {
  if (ctx.cyclic.has(b.id)) {
    const inCycle = b.blockedBy.filter((id) => ctx.cyclic.has(id));
    return wait(`on a blocking cycle with ${inCycle.join(', ')}`, { waitingOn: inCycle, waitingOnHuman: true, cycle: inCycle });
  }
  const open = b.blockedBy.filter((id) => ctx.siblings.has(id) && !ctx.done.has(id));
  if (!open.length) return null;
  const stuck = open.filter((id) => get(id).stuck);
  if (stuck.length) return wait(`blocked by ${stuck.join(', ')}, which need ${PERSON}`, { waitingOn: stuck, waitingOnHuman: true });
  return wait(`waiting for build tickets ${open.join(', ')}`, { waitingOn: open });
}

function inFlightByStamp(b, n, ctx) {
  return b.status === STATUS.BUILDING && n.at > 0 && ctx.now - n.at * 1000 < ctx.config.inFlightMinutes * 60_000;
}

function route(b, n, hasState, ctx, get) {
  if (b.closed) return { action: 'skip', reason: `ticket is ${b.status ?? 'closed'}` };
  if (b.inFlight === true) return wait('a builder is still working on it', { inFlight: true });
  if (b.inFlight === null && inFlightByStamp(b, n, ctx)) {
    return wait(`a builder was dispatched less than ${ctx.config.inFlightMinutes} minutes ago; treating it as in flight`, { inFlight: true });
  }
  if (b.status === STATUS.BUILT) return { action: 'built', reason: 'built and merged into the PR branch' };
  const blocked = blockedBy(b, ctx, get);
  let answer = null;
  if (b.status === STATUS.NEEDS_HUMAN) {
    if (!hasState) return wait(`at ${STATUS.NEEDS_HUMAN} with no loop state: waiting for ${PERSON}`, { waitingOnHuman: true });
    if (n.end === 'skip') return { action: 'skip', reason: `${PERSON} dropped it from the loop` };
    const override = b.answer?.override;
    const held = ctx.hold ?? (blocked && override !== 'skip' && override !== 'handoff' ? blocked.reason : null);
    if (!b.answer || held) {
      const reason = held && b.answer ? `${PERSON} answered, but it can't build yet: ${held}` : `waiting for ${PERSON} to answer in the thread`;
      return { action: 'needs_human', reason, terminal: true, question: b.question, setStatus: null, track: true };
    }
    n.consumed = true;
    n.answered = n.asked ?? (b.question ? fingerprint(b.question) : null);
    n.asked = null;
    n.redo = 0;
    if (b.answer.override === 'skip') {
      n.end = 'skip';
      return { action: 'skip', reason: `${PERSON} said to drop this build ticket`, track: true, humanReason: `dropped from the loop at ${PERSON}'s request` };
    }
    if (b.answer.override === 'handoff') {
      return { action: 'built', reason: `${PERSON} said to count it as built`, setStatus: STATUS.BUILT, track: true };
    }
    answer = b.answer.text || null;
  } else if (PR_ONLY_STATUSES.includes(b.status)) {
    return needsHuman(n, `${b.status} is a PR ticket status, not a build ticket status`);
  } else if (b.status !== null && ![STATUS.BUILDING, STATUS.READY, STATUS.DRAFT].includes(b.status)) {
    return needsHuman(n, `a build ticket cannot be ${b.status}`);
  }
  const returned = b.completed !== null || b.question !== null;
  if (!answer && b.question && fingerprint(b.question) !== n.answered) {
    return needsHuman(n, 'its builder is blocked on a question', b.question);
  }
  if (!answer && b.status === STATUS.BUILDING && b.completed === 'build') {
    if (b.pushed) {
      n.built = b.pushed;
      n.redo = 0;
      return { action: 'built', reason: 'its builder merged it into the PR branch', setStatus: STATUS.BUILT, track: true };
    }
    return needsHuman(
      n,
      'its builder finished without merging it into the PR branch',
      `The builder for ${b.id} finished without merging it into ${ctx.prBranch ?? 'the PR branch'}. Reply to build it again, or tell me what to do.`,
    );
  }
  if (blocked?.cycle) {
    return needsHuman(
      n,
      blocked.reason,
      `${b.id} and ${blocked.cycle.join(', ')} block each other (a blocking cycle), so none of them can build. Remove one of the blocking relations and reply, or reply "skip" to drop ${b.id}.`,
    );
  }
  if (blocked) return blocked;
  if (ctx.hold) return wait(ctx.hold);
  if (!b.branch) {
    return needsHuman(n, 'the build ticket has no branch name', `${b.id} has no branch name, so I can't name its branch. Which branch should this work go on?`);
  }
  if (b.status === STATUS.BUILDING && !returned && !answer) {
    n.redo += 1;
    if (n.redo > ctx.config.maxRedispatches) {
      const tries = n.redo;
      n.redo = 0;
      return needsHuman(
        n,
        `the builder was started ${tries} times without returning`,
        `The builder for ${b.id} has been started ${tries} times without returning a result. Reply to try again, or tell me what to do.`,
      );
    }
  } else {
    n.redo = 0;
  }
  n.at = seconds(ctx.now);
  const reason = answer ? `${PERSON} answered; build it again` : b.status === STATUS.BUILDING ? 'build not finished; build again' : 'ready to build';
  return { action: 'build', reason, setStatus: STATUS.BUILDING, track: true, ...(answer ? { answer } : {}) };
}

const PASSTHROUGH = ['question', 'answer', 'waitingOn', 'waitingOnHuman'];

function assemble(b, n, incoming, d, ctx) {
  const consumed = n.consumed === true;
  delete n.consumed;
  const setStatus = d.setStatus && d.setStatus !== b.status ? d.setStatus : null;
  const agent = d.action === 'build';
  const decision = {
    ticket: b.id,
    kind: 'build',
    prTicket: ctx.prId,
    action: d.action,
    setStatus,
    state: null,
    reason: d.reason,
    terminal: d.terminal === true,
    inFlight: d.inFlight === true,
  };
  if (consumed) decision.answerConsumed = true;
  if (d.action === 'needs_human') decision.askHuman = setStatus === STATUS.NEEDS_HUMAN || n.asked !== incoming.asked || consumed;
  // The one-line reason a build ticket is at needs-human lives in its state.
  if (setStatus === STATUS.NEEDS_HUMAN || decision.askHuman || n.end !== incoming.end) n.reason = oneLine(d.humanReason ?? d.reason);
  else if (setStatus !== null) n.reason = null;
  if (d.track) decision.state = serializeBuildState(n);
  if (agent) {
    decision.agent = ctx.config.builder;
    decision.branch = b.branch;
    decision.prBranch = ctx.prBranch;
    decision.base = ctx.base;
  }
  for (const key of PASSTHROUGH) if (d[key] !== undefined && d[key] !== null) decision[key] = d[key];
  if (d.action === 'built') {
    Object.assign(decision, finishedWorktree(b.worktree, ctx.repo, { head: n.built, headName: 'the commit it was built into', branch: b.branch, branchName: 'its branch' }));
  }
  const returned = b.completed !== null || b.question !== null;
  // A queued build records only what is already in hand: a result that came back clears the stamp.
  const queuedState = d.track && parseBuildState(b.state) ? serializeBuildState({ ...incoming, at: returned ? 0 : incoming.at }) : null;
  return { decision, queuedState };
}

// Decide every build ticket of one PR ticket. `opts.hold` (a reason) stops new builds while still recording
// results that came back; `opts.prBranch` and `opts.base` go into each build brief.
export function evaluateBuilds(s, opts, config) {
  const tickets = s.buildTickets;
  const siblings = new Map(tickets.map((b) => [b.id, b]));
  const done = new Set(tickets.filter((b) => b.closed || builtNow(b) || droppedNow(b)).map((b) => b.id));
  const problems = [];
  const graph = new Map();
  for (const b of tickets) {
    for (const id of b.blockedBy) {
      if (!siblings.has(id)) {
        problems.push({
          ticket: b.id,
          blockedBy: id,
          reason: `${b.id} is blocked by ${id}, which is not a build ticket of ${s.ticket.id}; build tickets only block build tickets of the same PR ticket, so the relation is ignored`,
        });
      }
    }
    graph.set(b.id, b.blockedBy.filter((id) => siblings.has(id) && !done.has(id)));
  }
  const ctx = {
    prId: s.ticket.id,
    prBranch: opts.prBranch ?? s.ticket.branch,
    base: opts.base ?? null,
    hold: opts.hold ?? null,
    repo: s.repo,
    now: s.now,
    config,
    siblings,
    done,
    cyclic: cyclicIds(graph),
  };
  const results = new Map();
  const get = (id) => {
    if (results.has(id)) return results.get(id);
    const b = siblings.get(id);
    const { note: n, hasState } = stateOf(b);
    const returned = b.completed !== null || b.question !== null;
    if (returned) n.at = 0;
    const incoming = { ...stateOf(b).note };
    results.set(id, { stuck: false });
    const d = route(b, n, hasState, ctx, get);
    const out = assemble(b, n, incoming, d, ctx);
    const { action, inFlight, waitingOnHuman } = out.decision;
    out.stuck = action === 'needs_human' || (action === 'wait' && waitingOnHuman === true && !inFlight);
    out.progressing = action === 'build' || inFlight || (action === 'wait' && !waitingOnHuman);
    results.set(id, out);
    return out;
  };
  const list = tickets.map((b) => get(b.id));
  const built = tickets.filter((b, i) => list[i].decision.action === 'built').map((b) => b.id);
  const excluded = tickets.filter((b, i) => list[i].decision.action === 'skip').map((b) => b.id);
  const remaining = tickets.filter((b) => !built.includes(b.id) && !excluded.includes(b.id)).map((b) => b.id);
  return {
    results: list.map(({ decision, queuedState }) => ({ decision, queuedState })),
    problems,
    summary: {
      built,
      remaining,
      progressing: remaining.filter((id) => results.get(id).progressing),
      stuck: remaining.filter((id) => results.get(id).stuck),
      active: tickets.filter((b) => !excluded.includes(b.id)).map((b) => b.id),
    },
  };
}
