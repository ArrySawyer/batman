import {
  AGENT_ACTIONS,
  CI_STATUSES,
  InputError,
  LOOP_STATUSES,
  PERSON,
  PR_STATES,
  STATUS,
  STATUSES,
  isClosed,
  loopStatus,
} from './constants.js';
import { evaluateBuilds, normalizeBuildTicket, unbuilt } from './build.js';
import { fingerprint, freshState, parseState, serializeState } from './state.js';
import {
  badWorktreePath,
  finishedWorktree,
  normalizeAnswer,
  normalizeTime,
  normalizeWorktree,
  oneLine,
  sameSha,
  seconds,
  str,
} from './util.js';
import { parseVerdict } from './verdict.js';

export { sameSha };

// Where a PR ticket is in the loop. `building` and `in loop` are its working stages: the `building` status, and any
// `in-review-loop-N` status (the review-and-fix loop). Whether a review or a fix comes next in the loop is not in the
// status: it comes from the loop state (the last review's verdict and head, a returned fix, a dropped subagent).
// `handed off` is not a status either: it is `needs-human` with `end=handoff` in the loop state (ready to merge).
const STAGE = Object.freeze({
  BUILDING: STATUS.BUILDING,
  LOOP: 'in loop',
  NEEDS_HUMAN: STATUS.NEEDS_HUMAN,
  HANDED_OFF: 'handed off',
});

function statusOf(stage, action, round) {
  if (stage === STAGE.HANDED_OFF) return STATUS.NEEDS_HUMAN;
  if (stage === STAGE.LOOP) return loopStatus(action, round);
  return stage;
}

const LOOP_ACTIONS = ['review', 'fix', 'update_base'];
const ACTION_STAGE = { build: STAGE.BUILDING, review: STAGE.LOOP, fix: STAGE.LOOP, update_base: STAGE.LOOP };
const AGENT_ROLE = { build: 'builder', review: 'reviewer', fix: 'fixer', update_base: 'fixer' };
const RESUME_OF = { build: 'build', review: 'review', fix: 'fix', update_base: 'review' };
const WORKING_STAGES = [STAGE.BUILDING, STAGE.LOOP];
const PARKED_STAGES = [STAGE.HANDED_OFF, STAGE.NEEDS_HUMAN];
// A blocker that may be pushing to its branch: building, or anywhere in its review-and-fix loop (its next fix may
// push). Its moved head is not merged in until it settles.
const PUSHING_STATUSES = [STATUS.BUILDING, ...LOOP_STATUSES];
const IN_LOOP_STATUSES = [STATUS.READY, STATUS.BUILDING, ...LOOP_STATUSES];
// Actions that keep a person's answer for the next fix (`ans`) until that fix comes back.
const ANSWER_CARRIERS = ['review', 'fix', 'update_base', 'wait', 'retarget'];
const RECREATE_ACTIONS = LOOP_ACTIONS;
const ADDRESS_SOURCES = ['request', 'monitor'];
function normalizeStatus(value, name) {
  const status = str(value);
  if (status !== null && !STATUSES.includes(status)) throw new InputError(`${name} "${status}" is not a status; the statuses are ${STATUSES.join(', ')}`);
  return status;
}

function normalizeBlocker(raw) {
  if (!raw || typeof raw.id !== 'string' || raw.id === '') throw new InputError('every blocker needs an id');
  return {
    id: raw.id,
    status: normalizeStatus(raw.status, `blocker ${raw.id}: status`),
    handedOff: raw.handedOff === true,
    closed: isClosed(raw),
    prState: raw.prState ? String(raw.prState).toLowerCase() : null,
    branch: str(raw.branch),
    head: str(raw.head),
    repo: str(raw.repo),
  };
}

// The PR a draft ticket waits for: `value` is the header line's value as written, `pr` its `owner/repo#N` (null when
// malformed), `state` what the dispatcher read (open, merged, closed; null or absent when it could not).
function normalizeWaitsFor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const state = raw.state ? String(raw.state).toLowerCase() : null;
  if (state !== null && !PR_STATES.includes(state)) throw new InputError(`snapshot.waitsFor.state must be one of ${PR_STATES.join(', ')}`);
  const pr = str(raw.pr);
  return { value: str(raw.value) ?? pr ?? '', pr, state };
}

export function normalizeSnapshot(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('snapshot must be a JSON object');
  const ticket = raw.ticket;
  if (!ticket || typeof ticket.id !== 'string' || ticket.id === '') throw new InputError('snapshot.ticket.id is required');
  const buildTickets = Array.isArray(raw.buildTickets) ? raw.buildTickets.map((b) => normalizeBuildTicket(b, ticket.id)) : [];
  const ids = buildTickets.map((b) => b.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new InputError(`build ticket ${dup} is listed twice`);
  const defaultBranch = str(raw.defaultBranch);
  let pr = null;
  if (raw.pr) {
    const state = String(raw.pr.state ?? 'open').toLowerCase();
    if (!PR_STATES.includes(state)) throw new InputError(`snapshot.pr.state must be one of ${PR_STATES.join(', ')}`);
    if (typeof raw.pr.head !== 'string' || raw.pr.head === '') throw new InputError('snapshot.pr.head (commit SHA) is required');
    if (!defaultBranch) throw new InputError("snapshot.defaultBranch (the repo's default branch) is required when there is a PR");
    // The PR body is for people: the loop state lives in the PR ticket's state.json, so a body is never read.
    const { body: _body, ...fields } = raw.pr;
    pr = {
      ...fields,
      state,
      draft: raw.pr.draft === true,
      baseBehind: raw.pr.baseBehind === true ? true : raw.pr.baseBehind === false ? false : null,
      base: str(raw.pr.base),
      pushedAt: normalizeTime(raw.pr.pushedAt, 'snapshot.pr.pushedAt'),
    };
  }
  const ci = { status: 'none', logsReadable: true, url: null, head: null, ...(raw.ci ?? {}) };
  ci.status = String(ci.status).toLowerCase();
  if (!CI_STATUSES.includes(ci.status)) throw new InputError(`snapshot.ci.status must be one of ${CI_STATUSES.join(', ')}`);
  ci.head = str(ci.head);
  ci.since = normalizeTime(ci.since, 'snapshot.ci.since');
  ci.nothingToFix = ci.nothingToFix === true;
  ci.nothingToFixReason = str(ci.nothingToFixReason);
  if ((ci.status === 'success' || ci.status === 'failure') && !ci.head) {
    throw new InputError('snapshot.ci.head (the commit the checks ran on) is required when CI reports success or failure');
  }
  const completed = raw.completed ?? null;
  if (completed !== null && !AGENT_ACTIONS.includes(completed)) {
    throw new InputError(`snapshot.completed must be ${AGENT_ACTIONS.join(', ')} or null`);
  }
  // "Address the review": the id of the request (a person's message id or time), or `{ id, source: "monitor", urls }`
  // for the monitor's pass over people's pending comments (`id`: any stable string, e.g. the comment ids joined;
  // `urls`: those comments, for a note to the person). A monitor pass is capped (`maxFeedbackFixes`); a person's request is not.
  let addressReview = null;
  let addressSource = 'request';
  let addressUrls = [];
  if (raw.addressReview != null && raw.addressReview !== false) {
    const spec = typeof raw.addressReview === 'object' && !Array.isArray(raw.addressReview) ? raw.addressReview : { id: raw.addressReview };
    addressReview = str(spec.id);
    if (!addressReview) {
      throw new InputError("snapshot.addressReview must be the id of a person's request (the message id or time), or { id, source, urls }, or null");
    }
    if (spec.source != null && !ADDRESS_SOURCES.includes(spec.source)) {
      throw new InputError(`snapshot.addressReview.source must be one of ${ADDRESS_SOURCES.join(', ')}`);
    }
    addressSource = spec.source ?? 'request';
    addressUrls = Array.isArray(spec.urls) ? spec.urls.map(str).filter(Boolean) : [];
  }
  const now = normalizeTime(raw.now ?? ctx.now, 'now') ?? Date.now();
  return {
    ticket: {
      id: ticket.id,
      status: normalizeStatus(ticket.status, 'snapshot.ticket.status'),
      stage: null,
      closed: isClosed(ticket),
      branch: str(ticket.branch),
      state: ticket.state ?? null,
    },
    buildTickets,
    inFlight: raw.inFlight === true ? true : raw.inFlight === false ? false : null,
    repo: str(raw.repo),
    waitsFor: normalizeWaitsFor(raw.waitsFor),
    blockers: Array.isArray(raw.blockers) ? raw.blockers.map(normalizeBlocker) : [],
    defaultBranch,
    pr,
    review: raw.review ?? null,
    ci,
    completed,
    mergedFrom: str(raw.mergedFrom),
    question: str(raw.question),
    answer: normalizeAnswer(raw.answer),
    addressReview,
    addressSource,
    addressUrls,
    worktree: normalizeWorktree(raw.worktree),
    now,
  };
}

function wantsRecreate(s, d) {
  return !s.worktree.exists && s.pr?.state === 'open' && s.ticket.branch && RECREATE_ACTIONS.includes(d.action);
}

function worktreeActions(s, d) {
  const w = s.worktree;
  if (!w) return {};
  if (d.action === 'handoff' && w.exists) {
    return finishedWorktree(w, s.repo, { head: s.pr?.head, headName: 'the PR head', branch: s.ticket.branch, branchName: 'the ticket branch' });
  }
  if (wantsRecreate(s, d)) {
    return { recreateWorktree: { path: w.path, branch: s.ticket.branch, from: `origin/${s.ticket.branch}`, repo: s.repo } };
  }
  return {};
}

function worktreeBlock(s, d) {
  const w = s.worktree;
  if (!w || !RECREATE_ACTIONS.includes(d.action)) return null;
  const bad = badWorktreePath(w.path);
  if (bad) return { why: bad, hint: 'Check the worktree path the snapshot reports' };
  if (w.exists) {
    const fix = `Bring ${w.path} to the PR head, or remove it if it holds nothing unpushed so I recreate it`;
    if (!w.head) return { why: `the HEAD of its worktree ${w.path} is unknown`, hint: fix };
    if (!sameSha(w.head, s.pr?.head)) {
      return { why: `its worktree ${w.path} is at ${w.head}, not the PR head ${s.pr?.head ?? '(none)'}`, hint: fix };
    }
    return null;
  }
  if (wantsRecreate(s, d) && !s.repo) {
    return { why: `its worktree ${w.path} has to be recreated but the repo is unknown`, hint: 'Tell me which repo it belongs to' };
  }
  return null;
}

function guardWorktree(s, m, d) {
  const block = worktreeBlock(s, d);
  if (!block) return d;
  const carried = {};
  for (const key of ['findings', 'nits', 'answer']) if (d[key] !== undefined) carried[key] = d[key];
  return needsHuman(m, `${d.action} not dispatched: ${block.why}`, {
    resume: RESUME_OF[d.action],
    question: `I can't start the ${d.action} for ${s.ticket.id}: ${block.why}. ${block.hint}, then reply to continue, or reply "skip".`,
    ...carried,
  });
}

function dispatch(action, reason, setStage, extra = {}) {
  return { action, reason, setStage, ...extra };
}

function terminal(action, reason, extra = {}) {
  return { action, reason, setStage: null, terminal: true, ...extra };
}

function wait(reason, extra = {}) {
  return { action: 'wait', reason, setStage: null, waitingOn: [], waitingOnHuman: false, ...extra };
}

function needsHuman(m, reason, { question, resume, ...extra } = {}) {
  if (resume) m.resume = resume;
  m.rt = null;
  const q = question ?? reason;
  m.asked = fingerprint(q);
  return { action: 'needs_human', reason, setStage: STAGE.NEEDS_HUMAN, terminal: true, question: q, ...extra };
}

// needs-human because every remaining build ticket is stuck: each one already asked its own question,
// so this one is not posted again (`quiet`).
function stuckBuilds(m, reason, extra) {
  m.resume = 'build';
  m.rt = null;
  return { action: 'needs_human', reason, setStage: STAGE.NEEDS_HUMAN, terminal: true, question: reason, quiet: true, ...extra };
}

function checkpoint(m) {
  const { saved, ...state } = m;
  m.saved = state;
}

function isMerged(b) {
  return b.prState === 'merged';
}

function isAbandoned(b) {
  return !isMerged(b) && (b.closed || b.prState === 'closed');
}

// A blocker in another repo only sets release order, which is a person's to follow when merging: its code is not needed
// to build or review this PR, so it never holds either. (A blocker whose repo is unknown still holds, as it may be
// a same-repo one to stack on.)
function isElsewhere(b, s) {
  return Boolean(b.repo && s.repo && b.repo !== s.repo);
}

function gateBlockers(s, ctx) {
  const ids = (list) => list.map((b) => b.id);
  const blockers = s.blockers.filter((b) => !isElsewhere(b, s));
  if (ctx.cyclic?.has(s.ticket.id)) {
    const inCycle = s.blockers.filter((b) => ctx.cyclic.has(b.id));
    return { wait: true, onHuman: true, ids: ids(inCycle), reason: `blocking cycle through ${ids(inCycle).join(', ')}` };
  }
  const abandoned = blockers.filter(isAbandoned);
  if (abandoned.length) {
    const list = ids(abandoned).join(', ');
    return {
      human: true,
      reason: `blocked by ${list}, closed without a merged PR`,
      question: `${s.ticket.id} is blocked by ${list}, which closed without a merged PR, so there is nothing to build on. Remove the blocking relation (its Blocked by line) and reply to build on ${s.defaultBranch ?? 'the default branch'}, or reply "skip".`,
    };
  }
  const open = blockers.filter((b) => !isMerged(b));
  if (ctx.planIds) {
    const outside = open.filter((b) => !ctx.planIds.has(b.id));
    if (outside.length) {
      return { wait: true, onHuman: true, ids: ids(outside), reason: `blocked by ${ids(outside).join(', ')}, which are not in this feature's plan` };
    }
  }
  const stuck = open.filter((b) => !b.handedOff && !IN_LOOP_STATUSES.includes(b.status));
  if (stuck.length) {
    return { wait: true, onHuman: true, ids: ids(stuck), reason: `blocked by ${ids(stuck).join(', ')}, which need ${PERSON}` };
  }
  const unfinished = open.filter((b) => !b.handedOff);
  if (unfinished.length) {
    return { wait: true, onHuman: false, ids: ids(unfinished), reason: `waiting for blockers ${ids(unfinished).join(', ')}` };
  }
  const unknownRepo = open.filter((b) => !b.repo || !s.repo);
  if (unknownRepo.length) {
    return {
      wait: true,
      onHuman: true,
      ids: ids(unknownRepo),
      reason: `blocked by ${ids(unknownRepo).join(', ')}, whose repo is unknown; stacking only works within a repo, so merge it first or set its Repo line`,
    };
  }
  if (open.length > 1) {
    return {
      wait: true,
      onHuman: true,
      ids: ids(open),
      reason: `stacked on ${ids(open).join(', ')}; a stack needs a single base, so merge all but one`,
    };
  }
  if (open.length === 1) {
    const [b] = open;
    if (!b.branch || !b.head) {
      return { wait: true, onHuman: true, ids: [b.id], reason: `blocker ${b.id} has no branch or head commit to stack on` };
    }
    return { wait: false, base: b.branch, stackedOn: b.id, onto: b.head };
  }
  return { wait: false };
}

// Stacked PRs are reviewed one after the other: an open PR stacked on a blocker (`stack` in its loop state) does
// nothing while that blocker can still change, that is until it is handed off or merged. The same blocker rules as
// the build phase decide whether it waits on the blocker or on a person. A merged or abandoned blocker, or one that is
// no longer a blocker, is left to the stack upkeep (`fromStack`). While it waits the PR ticket is queued at
// `ready`, keeping its loop state.
function stackHold(s, m, ctx) {
  const b = s.blockers.find((x) => x.id === m.stack);
  if (!b || isMerged(b) || isAbandoned(b)) return null;
  const gate = ctx.cyclic?.has(s.ticket.id) ? gateBlockers(s, ctx) : gateBlockers({ ...s, blockers: [b] }, ctx);
  if (!gate.wait) return null;
  // A base update that was already running when the hold began still records what it merged.
  if (s.completed === 'update_base' && s.mergedFrom) m.onto = s.mergedFrom;
  const reason = gate.onHuman
    ? `stacked on ${b.id}; not reviewed while ${gate.reason}`
    : `waiting for blocker ${b.id} to finish its review loops (handed off or merged) before reviewing this stacked PR`;
  return wait(reason, {
    waitingOn: gate.ids,
    waitingOnHuman: gate.onHuman,
    stackedOn: b.id,
    setStage: s.ticket.stage ? STATUS.READY : null,
    hold: true,
  });
}

function fromBuilding(s, m, ctx) {
  if (s.pr) return dispatch('review', 'PR is open and not yet reviewed', STAGE.LOOP);
  if (s.ticket.stage === STAGE.BUILDING && s.completed === 'build') {
    return needsHuman(m, 'builder finished without opening a PR', { resume: 'build' });
  }
  const gate = gateBlockers(s, ctx);
  if (gate.human) return needsHuman(m, gate.reason, { resume: 'build', question: gate.question });
  if (gate.wait) return wait(gate.reason, { waitingOn: gate.ids, waitingOnHuman: gate.onHuman });
  if (!s.ticket.branch) {
    return needsHuman(m, 'the ticket has no branch name', {
      resume: 'build',
      question: `${s.ticket.id} has no branch name, so I can't name its branch. Which branch should this work go on?`,
    });
  }
  if (!s.defaultBranch) throw new InputError("snapshot.defaultBranch (the repo's default branch) is required to build");
  m.stack = gate.stackedOn ?? null;
  m.onto = gate.onto ?? null;
  const base = gate.base ?? s.defaultBranch;
  const reason = gate.stackedOn ? `build stacked on ${gate.stackedOn}` : s.ticket.stage ? 'build not finished; build again' : 'ready to build';
  return dispatch('build', reason, STAGE.BUILDING, { base, stackedOn: gate.stackedOn ?? null });
}

function fromBuildTickets(s, m, config, ctx) {
  const { ticket, pr } = s;
  if (!ticket.branch) {
    return needsHuman(m, 'the PR ticket has no branch name', {
      resume: 'build',
      question: `${ticket.id} has no branch name, so its PR has no branch. Which branch should this PR go on?`,
    });
  }
  let base = pr?.base ?? null;
  if (!pr) {
    const gate = gateBlockers(s, ctx);
    if (gate.human) return needsHuman(m, gate.reason, { resume: 'build', question: gate.question });
    if (gate.wait) return wait(gate.reason, { waitingOn: gate.ids, waitingOnHuman: gate.onHuman });
    if (!s.defaultBranch) throw new InputError("snapshot.defaultBranch (the repo's default branch) is required to build");
    m.stack = gate.stackedOn ?? null;
    m.onto = gate.onto ?? null;
    base = gate.base ?? s.defaultBranch;
  }
  const builds = evaluateBuilds(s, { prBranch: ticket.branch, base }, config);
  const { built, remaining, progressing, stuck } = builds.summary;
  const extra = { builds };
  if (!pr && built.length) extra.openPr = { base, branch: ticket.branch, stackedOn: m.stack ?? null };
  if (remaining.length === 0) {
    if (!built.length) {
      return needsHuman(m, 'every build ticket is closed or dropped, so there is nothing to review', {
        resume: 'build',
        question: `Every build ticket of ${ticket.id} is closed or dropped, so its PR has nothing in it. Add a build ticket and reply, or reply "skip".`,
        ...extra,
      });
    }
    if (!pr) return wait('every build ticket is built; open the draft PR, then review it', { setStage: STAGE.BUILDING, ...extra });
    return dispatch('review', 'every build ticket is built and merged into the PR branch', STAGE.LOOP, extra);
  }
  if (progressing.length) {
    return wait(`build tickets still building: ${remaining.join(', ')}`, { setStage: STAGE.BUILDING, waitingOn: remaining, ...extra });
  }
  return stuckBuilds(m, `every remaining build ticket needs ${PERSON}: ${stuck.join(', ')}`, extra);
}

// The nit pass: one fixer pass for the nits of a PASS review, owed once per cycle (`np` in the loop state). It is not
// a blocking round: it charges nothing, and the PR is handed off after it without another review. `nits` is empty
// when no review came back this tick (a queued pass, a resume); the brief then takes the PR body's **Nits left**.
function nitPass(reason, nits) {
  return dispatch('fix', reason, STAGE.LOOP, { findings: nits, nitPass: true });
}

// Resuming at a fix (a person answered a question the fixer stopped on): fix again with the answer, whatever commits
// the fixer pushed before it asked: its pass did not finish, so the head is not reviewed yet (a review would fail on
// what the answer is still to fix). A review only follows a fixer pass that finished without a pending question. The
// CLI keeps no findings: with `findings` empty, the fix brief takes them from the PR body's **Open findings** (or
// **Nits left**, for the nit pass), which the dispatcher wrote when the review came back.
function fromFixing(s, m) {
  if (m.np === 1) return nitPass('the nit pass is not finished; fix the nits again', []);
  return dispatch('fix', 'the fix is not finished; fix again', STAGE.LOOP, { findings: [] });
}

// A fixer pass came back. The nit pass is the last pass: whatever it did, the PR is handed off after it without a
// review (CI on the head it left still decides), so its head counts as the reviewed one. Any other fix is reviewed.
function fromFixReturned(s, m, config) {
  if (m.np === 1) {
    m.np = 2;
    m.verdict = 'PASS';
    m.reviewed = s.pr.head;
    checkpoint(m);
    return fromReviewing(s, m, config);
  }
  // A fixer that changed nothing found nothing to fix (or declined it all): that is not a finished fix pass, so it
  // charges no round and the identical head is not reviewed again.
  if (sameSha(s.pr.head, m.reviewed)) return fixChangedNothing(s, m);
  m.verdict = null;
  checkpoint(m);
  return dispatch('review', 'fix finished; review it', STAGE.LOOP);
}

function fixChangedNothing(s, m) {
  if (m.round > 0) m.round -= 1;
  const url = s.pr.url ?? `${s.ticket.id}'s PR`;
  return needsHuman(m, 'the fixer finished without changing the PR head', {
    resume: 'fix',
    question: `The fixer for ${url} finished without pushing anything (head still ${s.pr.head.slice(0, 7)}): it found nothing to change or declined every finding. Reply with what to fix, "handoff" to hand it off as is, or "skip".`,
  });
}

// The review-and-fix loop (`in-review-loop-N`). The status says only that the PR ticket is in the loop; what comes next
// is derived from the loop state: a fix that came back is reviewed; a subagent dispatched (stamped `at`) that never
// came back is restarted with a review of the current head; otherwise the last review decides (fix its findings,
// wait for CI, hand off), and a head with no valid review is reviewed.
function fromLoop(s, m, config) {
  if (!s.pr) return needsHuman(m, 'the PR ticket is in the review loop but there is no PR', { resume: 'build' });
  if (s.want === 'fix') return fromFixing(s, m);
  if (s.completed === 'fix') return fromFixReturned(s, m, config);
  if (s.dropped) {
    return dispatch('review', 'the last subagent stopped without returning a result; review the current head again', STAGE.LOOP);
  }
  return fromReviewing(s, m, config);
}

function fixOrCap(s, m, config, reason, findings) {
  if (m.round >= config.maxRounds) {
    const list = findings.length ? findings.map((f) => `[${f.id}] ${f.text}`).join('; ') : reason;
    return needsHuman(m, `round cap (${config.maxRounds}) reached: ${reason}`, {
      resume: 'fix',
      question: `Hit the ${config.maxRounds}-round cap with open blocking findings: ${list}. How should I proceed?`,
      findings,
    });
  }
  m.round += 1;
  return dispatch('fix', reason, STAGE.LOOP, { findings });
}

function readReview(s) {
  const { review, pr } = s;
  if (!review) return { error: 'the reviewer returned no review' };
  if (typeof review !== 'object' || typeof review.text !== 'string') {
    return { error: 'review.text is missing; only the review text is accepted' };
  }
  if (!str(review.head)) return { error: 'review.head (the commit reviewed) is missing' };
  if (!sameSha(review.head, pr.head)) return { error: `review covered ${review.head} but the PR head is ${pr.head}` };
  const parsed = parseVerdict(review.text);
  if (parsed.verdict === 'INVALID') return { error: parsed.error };
  return { review: parsed };
}

function ciState(s, m, config) {
  const { ci, pr } = s;
  let since = null;
  let why = 'waiting for CI';
  if (ci.status !== 'none' && ci.head && !sameSha(ci.head, pr.head)) {
    since = pr.pushedAt;
    why = `CI has not reported on ${pr.head} yet`;
  } else if (ci.status === 'none') {
    if (pr.pushedAt === null) return { status: 'pending', why: 'no CI checks yet, and no push time to start the grace period from' };
    if (s.now - pr.pushedAt < config.ciGraceMinutes * 60_000) {
      return { status: 'pending', why: 'no CI checks yet; within the grace period after the latest push' };
    }
    return { status: 'none', why: null };
  } else if (ci.status === 'pending') {
    since = ci.since ?? pr.pushedAt;
  } else {
    return { status: ci.status, why: null };
  }
  if (since !== null && s.now - Math.max(since, m.ciw * 1000) > config.ciPendingMinutes * 60_000) {
    return { status: 'stuck', why };
  }
  return { status: 'pending', why };
}

// CI is failing on the head the review passed. First, once per head, the failed jobs are re-run (when the gateway
// offers it: `config.ciRerun`); a failure that stays then goes to a fixer when the log gives it something concrete,
// and to a person when the dispatcher found nothing to fix in it (`ci.nothingToFix`: a runner interruption, a flake).
function fromFailingCi(s, m, config, nits) {
  const { ci, pr } = s;
  if (config.ciRerun && !sameSha(m.rr, pr.head)) {
    m.rr = pr.head;
    return {
      action: 'rerun_ci',
      reason: `CI failed on ${pr.head}; re-run its failed jobs once`,
      setStage: null,
      waitingOnCi: true,
      ...(ci.url ? { ciUrl: ci.url } : {}),
      nits,
    };
  }
  if (ci.nothingToFix) {
    const why = ci.nothingToFixReason ? ` (${ci.nothingToFixReason})` : '';
    return needsHuman(m, `CI failed on ${pr.head} and the log shows nothing to fix`, {
      resume: 'review',
      question: `CI failed on ${pr.head.slice(0, 7)} and the log shows nothing to fix${why}. Please re-run it${ci.url ? ` (${ci.url})` : ''}, then reply \`continue\`.`,
      ciUrl: ci.url ?? null,
      nits,
    });
  }
  if (ci.logsReadable === false) {
    return needsHuman(m, 'CI is failing and its logs are not readable', {
      resume: 'fix',
      question: `CI is failing and I can't read the logs${ci.url ? `: ${ci.url}` : ''}. What is failing?`,
      ciUrl: ci.url ?? null,
    });
  }
  const finding = { id: 'CI-1', text: `CI is failing${ci.url ? ` (${ci.url})` : ''}` };
  return { ...fixOrCap(s, m, config, 'review passed but CI is failing', [finding]), nits };
}

function fromReviewing(s, m, config) {
  const { pr } = s;
  let findings = [];
  let nits = [];
  if (s.review || s.completed === 'review') {
    const result = readReview(s);
    if (result.error) {
      m.bad += 1;
      checkpoint(m);
      if (m.bad >= 2) {
        return needsHuman(m, `review output was invalid ${m.bad} times in a row (${result.error})`, { resume: 'review' });
      }
      return dispatch('review', `review output was invalid (${result.error}); review again`, null);
    }
    m.verdict = result.review.verdict;
    m.reviewed = pr.head;
    m.bad = 0;
    findings = result.review.blocking;
    nits = result.review.nits;
    // A new review replaces a nit pass still owed; a pass already done in this cycle is not owed again.
    if (m.np !== 2) m.np = m.verdict === 'PASS' && nits.length > 0 ? 1 : 0;
    checkpoint(m);
  }
  if (!sameSha(m.reviewed, pr.head) || !m.verdict) {
    const reason = m.reviewed && !sameSha(m.reviewed, pr.head) ? 'new commits since the last review' : 'no review of the current head';
    return dispatch('review', reason, null);
  }
  if (m.verdict === 'FAIL') return { ...fixOrCap(s, m, config, 'review found blocking issues', findings), nits };
  if (m.np === 1) return nitPass('review passed with nits; one fix pass for the nits, then hand off', nits);
  const ci = ciState(s, m, config);
  switch (ci.status) {
    case 'success':
      return terminal('handoff', 'review passed and CI is green on the current head', {
        setStage: STAGE.HANDED_OFF,
        nits,
        humanReason: 'ready to merge, review passed, CI green',
      });
    case 'pending':
      return wait(`review passed; ${ci.why}`, { waitingOnCi: true, nits });
    case 'stuck':
      return needsHuman(m, `review passed but CI has been pending for over ${config.ciPendingMinutes} minutes`, {
        resume: 'review',
        question: `CI on ${pr.url ?? 'the PR'} has been pending for over ${config.ciPendingMinutes} minutes${s.ci.url ? ` (${s.ci.url})` : ''}. Reply "retry" to keep waiting, "handoff" to hand it off anyway, or "skip".`,
        nits,
      });
    case 'failure':
      return fromFailingCi(s, m, config, nits);
    default:
      return terminal('handoff', `review passed and the PR reports no CI checks after ${config.ciGraceMinutes} minutes`, {
        setStage: STAGE.HANDED_OFF,
        nits,
        humanReason: `ready to merge, review passed, no CI checks reported after ${config.ciGraceMinutes} minutes`,
      });
  }
}

function settleBase(s, m, pr) {
  if (m.stack) {
    const b = s.blockers.find((x) => x.id === m.stack);
    if (b && !isAbandoned(b)) return;
    m.stack = null;
    m.onto = null;
    m.up = null;
  }
  if (pr.state !== 'open' || !pr.base || pr.base === s.defaultBranch || pr.base === m.base) return;
  const b = s.blockers.find((x) => x.branch === pr.base && x.head && !isMerged(x) && !isAbandoned(x));
  if (b) {
    m.stack = b.id;
    m.onto = b.head;
  } else {
    m.base = pr.base;
  }
}

function retargetQuestion(s, base) {
  const { pr } = s;
  return `Please change the base of ${pr.url ?? `${s.ticket.id}'s PR`} from ${pr.base} to ${base} in GitHub (Edit, next to the PR title): the gateway can't change a base. Then reply \`continue\`.`;
}

function askRetarget(s, m, base, stackedOn) {
  const question = retargetQuestion(s, base);
  m.rt = base;
  m.resume = 'review';
  m.asked = fingerprint(question);
  return {
    action: 'retarget',
    reason: `PR base is ${s.pr.base} but it should be ${base}; ${PERSON} has to change it`,
    setStage: STAGE.NEEDS_HUMAN,
    terminal: true,
    question,
    base,
    stackedOn,
    waitingOnHuman: true,
  };
}

function fromRetarget(s, m, config, ctx) {
  const base = m.rt;
  if (s.pr.base !== base) {
    if (s.answer) m.consumed = true;
    return terminal('retarget', `waiting for ${PERSON} to change the PR base to ${base}`, {
      question: retargetQuestion(s, base),
      base,
      stackedOn: m.stack,
      waitingOnHuman: true,
    });
  }
  const resume = m.resume ?? 'review';
  m.rt = null;
  m.asked = null;
  m.resume = null;
  const inner = route(
    {
      ...s,
      resumed: true,
      answer: null,
      question: null,
      completed: null,
      review: null,
      mergedFrom: null,
      want: resume,
      ticket: { ...s.ticket, stage: ACTION_STAGE[resume] },
    },
    m,
    config,
    ctx,
  );
  return { ...inner, setStage: inner.setStage ?? ACTION_STAGE[resume], reason: `PR now targets ${base}; ${inner.reason}` };
}

// What a ticket at needs-human with nothing to resume from is waiting on, in plain words. A question (in hand, or
// already posted: its fingerprint is in the state) is waiting for an answer; with none, the status alone holds it.
function waitingReason(s, m) {
  if (s.question) return `waiting for ${PERSON} to answer in the thread`;
  if (m.asked) return `waiting for ${PERSON} to answer in the thread (the question already posted there; its text is not in this snapshot)`;
  return `status is ${STATUS.NEEDS_HUMAN} and no question is pending: set it to ${STATUS.READY} to continue, or tell me what to do`;
}

function fromNeedsHuman(s, m, config, ctx) {
  if (m.rt && s.pr?.state === 'open') {
    const override = s.answer?.override;
    if (override !== 'skip' && override !== 'handoff') return fromRetarget(s, m, config, ctx);
    m.rt = null;
  }
  if (!s.answer) {
    if (s.buildTickets.length && (m.resume ?? 'build') === 'build') {
      // Stuck on its build tickets (or on itself before any build): a person answers on the build ticket that
      // asked, so re-check whether any of them can move again.
      const inner = fromBuildTickets(s, m, config, ctx);
      if (inner.action === 'needs_human' || (inner.action === 'wait' && !inner.setStage)) {
        return inner.action === 'needs_human' ? inner : { ...terminal('needs_human', `waiting for ${PERSON}: ${inner.reason}`, { question: null }), builds: inner.builds };
      }
      m.resume = null;
      m.asked = null;
      return { ...inner, setStage: inner.setStage ?? STAGE.BUILDING, reason: `a build ticket can move again; ${inner.reason}` };
    }
    return terminal('needs_human', waitingReason(s, m), { question: s.question ?? null });
  }
  const { override, text } = s.answer;
  m.consumed = true;
  m.answered =m.asked ?? (s.question ? fingerprint(s.question) : null);
  m.asked = null;
  if (override === 'skip') {
    m.resume = null;
    return terminal('skip', `${PERSON} said to skip this ticket`, { track: true, end: 'skip', humanReason: `dropped from the loop at ${PERSON}'s request` });
  }
  if (override === 'handoff') {
    if (!s.pr || s.pr.state !== 'open') {
      return needsHuman(m, `${PERSON} said to hand off, but there is no open PR`, {
        question: `${s.ticket.id} has no open PR to hand off. Reply "retry" to rebuild it or "skip".`,
      });
    }
    m.resume = null;
    return terminal('handoff', `${PERSON} said to hand off as is`, {
      setStage: STAGE.HANDED_OFF,
      answer: text || null,
      humanReason: `ready to merge, handed off at ${PERSON}'s request`,
    });
  }
  const pr = s.pr && s.pr.state === 'closed' && override === 'retry' ? null : s.pr;
  const resume = pr ? m.resume ?? 'review' : 'build';
  if (pr) {
    m.cycle += 1;
    settleBase(s, m, pr);
  }
  m.round = 0;
  if (m.np === 2) m.np = 0;
  m.resume = null;
  m.bad = 0;
  m.redo = 0;
  m.ciw = seconds(s.now);
  const resumed = {
    ...s,
    pr,
    resumed: true,
    answer: null,
    question: null,
    completed: null,
    review: null,
    mergedFrom: null,
    want: resume,
    ticket: { ...s.ticket, stage: ACTION_STAGE[resume] },
  };
  const inner = route(resumed, m, config, ctx);
  if (inner.action === 'fix' && m.round === 0 && !inner.nitPass) m.round = 1;
  if (text && pr && ANSWER_CARRIERS.includes(inner.action)) m.ans = 1;
  return {
    ...inner,
    setStage: inner.setStage ?? ACTION_STAGE[resume],
    reason: `${PERSON} answered; resuming ${resume}: ${inner.reason}`,
    answer: text || null,
  };
}

function missingMergedFrom(s, m, base) {
  return needsHuman(m, 'the base update finished without reporting the commit it merged', {
    resume: 'review',
    question: `The base update of ${s.pr.url ?? `${s.ticket.id}'s PR`} returned no merged commit, so I can't tell which ${base} commit it contains. Which commit did it merge?`,
  });
}

function fromStack(s, m) {
  const { pr } = s;
  const b = s.blockers.find((x) => x.id === m.stack);
  if (!b) {
    return needsHuman(m, `the PR is stacked on ${m.stack}, which is no longer a blocker`, {
      resume: 'review',
      question: `${s.ticket.id}'s PR is stacked on ${m.stack}, but ${m.stack} is no longer one of its blockers. Which base should it use?`,
    });
  }
  if (isMerged(b)) {
    if (s.completed === 'update_base') {
      if (!s.mergedFrom) return missingMergedFrom(s, m, s.defaultBranch);
      m.up = s.mergedFrom;
      m.onto = null;
      checkpoint(m);
    }
    if (!m.up) {
      return dispatch('update_base', `${b.id} merged; merge ${s.defaultBranch} into the branch`, STAGE.LOOP, {
        base: s.defaultBranch,
        stackedOn: b.id,
        blockerMerged: true,
      });
    }
    if (pr.base !== s.defaultBranch) return askRetarget(s, m, s.defaultBranch, b.id);
    m.stack = null;
    m.up = null;
    checkpoint(m);
    return dispatch('review', `merged ${s.defaultBranch} after ${b.id} merged; review it`, STAGE.LOOP);
  }
  if (isAbandoned(b)) {
    return needsHuman(m, `the PR is stacked on ${b.id}, which closed without merging`, {
      resume: 'review',
      question: `${s.ticket.id}'s PR is stacked on ${b.id}, which closed without a merged PR. Which base should it use, or reply "skip"?`,
    });
  }
  if (s.completed === 'update_base') {
    if (!s.mergedFrom) return missingMergedFrom(s, m, b.branch ?? b.id);
    m.onto = s.mergedFrom;
    checkpoint(m);
    if (b.branch && pr.base !== b.branch) return askRetarget(s, m, b.branch, b.id);
    return dispatch('review', `merged ${b.id} at ${s.mergedFrom}; review it`, STAGE.LOOP);
  }
  // The recorded `onto` can be stale or missing, so git has the last word: `pr.baseBehind` (the PR's base head is not
  // an ancestor of its head, checked by the dispatcher in a fresh fetch) means the PR lacks commits of its base.
  const moved = b.head && m.onto && !sameSha(b.head, m.onto);
  const behind = pr.baseBehind === true && Boolean(b.branch);
  if ((moved || behind) && !PUSHING_STATUSES.includes(b.status)) {
    const why = moved ? 'branch moved since this PR was built' : 'branch has commits this PR lacks (its base is behind)';
    return dispatch('update_base', `${b.id}'s ${why}; merge it in`, STAGE.LOOP, {
      base: b.branch,
      stackedOn: b.id,
    });
  }
  if (b.branch && pr.base !== b.branch) return askRetarget(s, m, b.branch, b.id);
  return null;
}

// An open PR on a base the loop state does not explain (no stack, no base a person accepted) waits for a person. An open
// PR with no loop state at all is fine: it simply starts at a review.
function checkBase(s, m) {
  const { pr, ticket } = s;
  if (!m.stack && pr.base && pr.base !== s.defaultBranch && pr.base !== m.base) {
    return needsHuman(m, `the PR targets ${pr.base}, not ${s.defaultBranch}, but its loop state records no stack`, {
      resume: 'review',
      question: `${pr.url ?? 'The PR'} for ${ticket.id} targets ${pr.base}, not ${s.defaultBranch}, but its loop state records no blocker it is stacked on. Reply to keep that base (stacking on the blocker whose branch it is, if any), or "skip".`,
    });
  }
  return null;
}

// Where a subagent's question resumes once a person answers: a builder's at the build; in the loop, a fixer's at the
// fix (`completed`, else the action the state line says was dispatched, `ran`) and anyone else's at a review.
function questionResume(s, pr) {
  if (s.ticket.stage === STAGE.BUILDING) return 'build';
  if (s.ticket.stage === STAGE.LOOP) return (s.completed ?? s.ran) === 'fix' ? 'fix' : 'review';
  return pr ? 'review' : 'build';
}

// The same batch of people's comments is still pending after its pass: the fixer pushed (or dropped) without
// answering them, e.g. its `Re:` replies failed. Do not start another pass (a fixer that keeps failing would loop
// forever, and a dropped pass stays counted in `fb`): a person decides.
function feedbackUnanswered(s, m) {
  const list = s.addressUrls.length ? `: ${s.addressUrls.join(' ')}` : '';
  return needsHuman(m, `feedback fix pushed but these comments are still unanswered${list}`, {
    resume: 'fix',
    question: `The feedback fix for ${s.pr.url ?? `${s.ticket.id}'s PR`} is done but these comments are still unanswered${list}. Reply with what to do (it goes to a fixer), "handoff" to leave it as it is, or "skip".`,
  });
}

// The monitor found people's comments to fix but its cap of feedback fix passes for this PR is used up: a person decides.
// No code changes; the dispatcher replies in the threads (marked) that it was raised to him.
function feedbackCap(s, m, config) {
  const list = s.addressUrls.length ? `: ${s.addressUrls.join(' ')}` : '';
  return needsHuman(m, `feedback fix cap (${config.maxFeedbackFixes}) reached; new comments${list}`, {
    resume: 'fix',
    question: `${s.pr.url ?? `${s.ticket.id}'s PR`} has new comments${list}, but I have already made ${m.fb} feedback fix passes on it. Reply with what to fix (it goes to a fixer), "handoff" to leave it as it is, or "skip".`,
  });
}

// A draft ticket with a `Waits for:` line is decided from the state of the PR it names, as the dispatcher read it.
function waitsForPr(s, m) {
  const { value, pr, state } = s.waitsFor;
  const bad = (reason) => terminal('skip', reason, { problems: [{ ticket: s.ticket.id, line: `Waits for: ${value}`, reason }] });
  if (!pr) return bad(`Waits for: "${value}" is not owner/repo#N, so the ticket stays ${STATUS.DRAFT}`);
  if (state === 'open') return wait(`waiting for ${pr} to merge`, { waitsFor: pr });
  if (state === 'merged') return wait(`${pr} merged; ${STATUS.READY} to build`, { finish: STATUS.READY, promoted: true });
  if (state === 'closed') {
    return needsHuman(m, `${pr}, the PR it waited for, closed without merging`, {
      question: `${s.ticket.id} waited for ${pr}, which closed without merging, so there is nothing to wait for. Remove its Waits for line and set the ticket to ${STATUS.READY}, or reply "skip" to drop it.`,
    });
  }
  return bad(`could not read ${pr}, the PR it waits for, so the ticket stays ${STATUS.DRAFT}`);
}

function route(s, m, config, ctx) {
  const { ticket } = s;
  let { pr } = s;
  if (ticket.closed) return terminal('skip', `ticket is ${ticket.status ?? 'closed'}`);
  if (pr?.state === 'merged') return terminal('skip', 'PR is merged', { finish: STATUS.DONE });
  if (ticket.status === STATUS.DRAFT && s.waitsFor) return waitsForPr(s, m);
  if (ticket.off) return terminal('skip', ticket.off);
  if (ticket.badStatus) return needsHuman(m, ticket.badStatus);
  if (pr?.state === 'closed' && ticket.stage === STAGE.BUILDING) {
    pr = null;
    s = { ...s, pr };
  }
  const freshQuestion = s.question && fingerprint(s.question) !== m.answered ? s.question : null;
  if (freshQuestion && ticket.stage !== STAGE.NEEDS_HUMAN) {
    return needsHuman(m, 'a subagent is blocked on a question', {
      question: freshQuestion,
      resume: questionResume(s, pr),
    });
  }
  const openPr = pr?.state === 'open';
  if (openPr && !s.resumed && ticket.stage !== STAGE.NEEDS_HUMAN) {
    const badBase = checkBase(s, m);
    if (badBase) return badBase;
  }
  // The monitor's pass only starts from a handed-off PR: a PR paused on a question keeps waiting for a person's answer.
  const monitor = s.addressSource === 'monitor';
  if (s.addressReview && openPr && PARKED_STAGES.includes(ticket.stage) && (!monitor || ticket.stage === STAGE.HANDED_OFF)) {
    const request = fingerprint(s.addressReview);
    const skipping = ticket.stage === STAGE.NEEDS_HUMAN && s.answer?.override === 'skip';
    if (request !== m.ar) {
      m.ar = request;
      if (!skipping) {
        if (monitor && m.fb >= config.maxFeedbackFixes) return feedbackCap(s, m, config);
        const answered = ticket.stage === STAGE.NEEDS_HUMAN && s.answer;
        if (answered) {
          m.answered = m.asked ?? (s.question ? fingerprint(s.question) : null);
          m.consumed = true;
          if (s.answer.text) m.ans = 1;
        }
        m.cycle += 1;
        // a person's request is a fix pass like any other (round 1 of the new cycle); a monitor pass is counted by `fb`
        // instead, so it leaves the round cap of the review that follows whole.
        m.round = monitor ? 0 : 1;
        if (monitor) m.fb += 1;
        m.np = 0;
        m.resume = null;
        m.bad = 0;
        m.redo = 0;
        m.asked = null;
        m.rt = null;
        const reason = monitor ? "fix people's pending PR comments" : `${PERSON} asked to address the review; fix the pending PR comments`;
        return dispatch('fix', reason, STAGE.LOOP, {
          findings: [],
          addressReview: true,
          ...(monitor ? { feedbackPass: m.fb } : {}),
          ...(answered && s.answer.text ? { answer: s.answer.text } : {}),
        });
      }
    } else if (monitor) {
      return feedbackUnanswered(s, m);
    }
  }
  if (ticket.stage === STAGE.NEEDS_HUMAN) return fromNeedsHuman(s, m, config, ctx);
  if (pr?.state === 'closed') {
    return needsHuman(m, 'PR was closed without merging', {
      question: `${pr.url ?? 'The PR'} for ${ticket.id} was closed without merging. Reply "retry" to rebuild it, "skip" to drop the ticket, or tell me what to do.`,
    });
  }
  const building = unbuilt(s.buildTickets).length > 0;
  const hold = openPr && m.stack && ticket.stage !== STAGE.HANDED_OFF ? stackHold(s, m, ctx) : null;
  if (hold && !building) return hold;
  if (hold) {
    // Build tickets added to a held PR still build; only the PR's own review waits for the blocker.
    const inner = fromBuildTickets(s, m, config, ctx);
    return inner.action === 'review' ? { ...hold, builds: inner.builds } : inner;
  }
  if (openPr && m.stack && !building) {
    const stacked = fromStack(s, m);
    if (stacked && ticket.stage === STAGE.HANDED_OFF && stacked.action === 'update_base') {
      m.cycle += 1;
      m.round = 0;
      m.np = 0;
      m.bad = 0;
      return { ...stacked, handoffUpdated: true };
    }
    if (stacked) return stacked;
  }
  switch (ticket.stage) {
    case STAGE.HANDED_OFF: {
      if (!pr) return needsHuman(m, 'the loop state says handed off but there is no PR');
      // A build ticket added after hand-off: a person may be merging the PR, so ask before pushing to it again.
      const late = unbuilt(s.buildTickets);
      if (late.length) {
        const list = late.join(', ');
        const what = late.length === 1 ? `build ticket ${list} was` : `build tickets ${list} were`;
        return needsHuman(m, `${what} added after hand-off`, {
          resume: 'review',
          question: `${what[0].toUpperCase()}${what.slice(1)} added to ${ticket.id} after its PR${pr.url ? ` (${pr.url})` : ''} was handed off. Reply to send the PR back to building (new commits, then a fresh review), or close ${late.length === 1 ? 'it' : 'them'} to keep the PR as handed off.`,
        });
      }
      return terminal('handoff', `handed off; waiting for ${PERSON} to merge`);
    }
    case STAGE.LOOP:
      return building ? fromBuildTickets(s, m, config, ctx) : fromLoop(s, m, config);
    default:
      return s.buildTickets.length ? fromBuildTickets(s, m, config, ctx) : fromBuilding(s, m, ctx);
  }
}

function inFlightByStamp(s, m, config) {
  return (
    m.at > 0 &&
    !s.ticket.closed &&
    s.pr?.state !== 'merged' &&
    WORKING_STAGES.includes(s.ticket.stage) &&
    s.now - m.at * 1000 < config.inFlightMinutes * 60_000
  );
}

// `redo` counts re-dispatches without a result. A builder is re-dispatched when its PR ticket is still at Agent
// building with nothing back; in the loop, a re-dispatch is the restart after a dropped subagent (`s.dropped`).
// Anything else resets it, except a review coming back: a fixer that keeps dropping is restarted with a review
// each time, and only the count, kept across those reviews, stops that.
function redispatch(s, m, config, d, returned) {
  if (!AGENT_ACTIONS.includes(d.action)) {
    m.redo = 0;
    return d;
  }
  const again = d.action === 'build' ? !returned && s.ticket.stage === STAGE.BUILDING : s.dropped === true;
  if (!again) {
    const reviewBack = s.completed === 'review' || (s.review !== null && s.completed === null);
    if (d.action === 'build' || !reviewBack) m.redo = 0;
    return d;
  }
  m.redo += 1;
  if (m.redo <= config.maxRedispatches) return d;
  const tries = m.redo;
  m.redo = 0;
  return needsHuman(m, `the ${d.action} subagent was started ${tries} times without returning`, {
    resume: RESUME_OF[d.action],
    question: `The ${d.action} subagent for ${s.ticket.id} has been started ${tries} times without returning a result. Reply to try again, or tell me what to do.`,
  });
}

const PASSTHROUGH = [
  'question',
  'problems',
  'waitsFor',
  'promoted',
  'base',
  'stackedOn',
  'blockerMerged',
  'findings',
  'nits',
  'answer',
  'addressReview',
  'feedbackPass',
  'waitingOn',
  'waitingOnHuman',
  'waitingOnCi',
  'ciUrl',
  'handoffUpdated',
  'openPr',
  'nitPass',
];

// The loop's memory for a PR ticket: its state.json, and nothing else.
export function loopState(s) {
  const state = parseState(s.ticket.state);
  return { m: state ?? freshState(), hasState: state !== null };
}

// What the ticket's status means for a PR ticket, given its loop state.
function statusGate(status, m, hasState) {
  switch (status) {
    case STATUS.READY:
      m.end = null;
      return { stage: null };
    case STATUS.BUILDING:
      m.end = null;
      return { stage: STAGE.BUILDING };
    case STATUS.LOOP_1:
    case STATUS.LOOP_2:
    case STATUS.LOOP_3:
      m.end = null;
      return { stage: STAGE.LOOP };
    case STATUS.NEEDS_HUMAN:
      if (!hasState) {
        return { off: `${STATUS.NEEDS_HUMAN} with no loop state (untriaged or human-only work); waiting for ${PERSON} to set ${STATUS.READY}` };
      }
      if (m.end === 'skip') return { off: `${PERSON} dropped it from the loop` };
      return { stage: m.end === 'handoff' ? STAGE.HANDED_OFF : STAGE.NEEDS_HUMAN };
    case STATUS.DRAFT:
      return { off: `${STATUS.DRAFT}; waiting for ${PERSON} to set ${STATUS.READY}` };
    case STATUS.DONE:
    case STATUS.CLOSED:
      return { stage: null };
    case STATUS.BUILT:
      return { badStatus: `${STATUS.BUILT} is a build ticket status, not a PR ticket status` };
    default:
      return { badStatus: 'the PR ticket has no status' };
  }
}

export function isHandedOff(raw) {
  try {
    const s = normalizeSnapshot(raw);
    const { m } = loopState(s);
    return s.ticket.status === STATUS.NEEDS_HUMAN && m.end === 'handoff';
  } catch {
    return false;
  }
}

function buildsOf(s, config, routed, reason) {
  if (!s.buildTickets.length) return null;
  return routed?.builds ?? evaluateBuilds(s, { hold: `${s.ticket.id} is not building: ${reason}` }, config);
}

function withBuilds(decision, builds) {
  if (!builds) return decision;
  decision.builds = builds.results.map((r) => r.decision);
  if (builds.problems.length) decision.problems = [...(decision.problems ?? []), ...builds.problems];
  return decision;
}

export function evaluate(raw, config, ctx = {}) {
  const s = normalizeSnapshot(raw, ctx);
  const { m, hasState } = loopState(s);
  Object.assign(s.ticket, statusGate(s.ticket.status, m, hasState));
  const incoming = { ...m };
  const askedBefore = m.asked;
  const returned = s.completed !== null || s.review !== null || s.question !== null;
  s.ran = m.run;
  if (returned) {
    m.at = 0;
    m.run = null;
  }
  // The fix that carried a person's answer came back: the answer is spent.
  if (s.completed === 'fix') m.ans = 0;
  if (s.inFlight === true || (s.inFlight !== false && inFlightByStamp(s, m, config))) {
    const reason =
      s.inFlight === true
        ? 'a subagent is still working on it'
        : `a subagent was dispatched less than ${config.inFlightMinutes} minutes ago; treating it as in flight`;
    const builds = buildsOf(s, config, null, reason);
    const decision = {
      ticket: s.ticket.id,
      kind: 'pr',
      action: 'wait',
      round: m.round,
      cycle: m.cycle,
      maxRounds: config.maxRounds,
      setStatus: null,
      state: null,
      reason,
      terminal: false,
      inFlight: true,
      waitingOn: [],
      waitingOnHuman: false,
    };
    return { decision: withBuilds(decision, builds), queuedState: null, builds };
  }
  // In the loop, a subagent was dispatched (stamped `at`) and nothing came back, and none is running: it dropped.
  // Whatever it was doing, the loop restarts with a review of the current head. A dropped fix gives its round back,
  // so a fixer that never returned does not move the PR ticket to a later loop.
  if (!returned && m.at > 0 && s.ticket.stage === STAGE.LOOP && s.pr?.state === 'open') {
    if (m.run === 'fix' && m.np === 1) m.np = 0;
    else if (m.run === 'fix' && m.round > 0) m.round -= 1;
    // (a dropped monitor fix runs at round 0 and keeps its `fb`: the pass stays used, so repeated drops reach the cap)
    m.at = 0;
    m.run = null;
    m.verdict = null;
    checkpoint(m);
    s.dropped = true;
  }
  const routed = route(s, m, config, ctx);
  const d = redispatch(s, m, config, guardWorktree(s, m, routed), returned);
  const builds = buildsOf(s, config, routed, d.reason);
  const saved = m.saved ?? null;
  const consumed = m.consumed === true;
  delete m.saved;
  delete m.consumed;
  if (saved) delete saved.consumed;
  const agent = AGENT_ACTIONS.includes(d.action);
  const nextStage = d.setStage ?? (LOOP_ACTIONS.includes(d.action) ? STAGE.LOOP : null);
  const stageChange = nextStage && nextStage !== s.ticket.stage ? nextStage : null;
  // The nit pass charges no round, so it stays on the loop of the review it follows.
  const target = nextStage ? statusOf(nextStage, d.nitPass ? 'review' : d.action, m.round) : null;
  const setStatus = target && target !== s.ticket.status ? target : d.finish && d.finish !== s.ticket.status ? d.finish : null;
  const handoff = d.action === 'handoff' && stageChange === STAGE.HANDED_OFF;
  m.at = agent ? seconds(s.now) : 0;
  m.run = agent ? d.action : null;
  const answerInBody = m.ans > 0 && (d.action === 'review' || d.action === 'fix');
  if (!ANSWER_CARRIERS.includes(d.action)) m.ans = 0;
  // A stacked PR held back for its blocker is queued: its status goes back to ready, keeping its loop state.
  const tracked = (d.action !== 'skip' || d.track === true) && !(d.action === 'wait' && !s.ticket.stage && !d.setStage);
  if (d.action === 'handoff') m.end = 'handoff';
  else if (d.end) m.end = d.end;
  else if (tracked) m.end = null;
  const decision = {
    ticket: s.ticket.id,
    kind: 'pr',
    action: d.action,
    round: m.round,
    cycle: m.cycle,
    maxRounds: config.maxRounds,
    setStatus,
    state: null,
    reason: d.reason,
    terminal: d.terminal === true,
  };
  if (consumed) decision.answerConsumed = true;
  const parked = PARKED_STAGES.includes(stageChange ?? s.ticket.stage);
  if (d.action === 'needs_human' || d.action === 'retarget') {
    decision.askHuman = !d.quiet && (stageChange === STAGE.NEEDS_HUMAN || m.asked !== askedBefore || consumed);
  }
  // The one-line reason a ticket is at needs-human lives in its state.
  if (!parked) m.reason = null;
  else if (setStatus !== null || stageChange !== null || decision.askHuman || (m.end !== incoming.end && m.end)) {
    m.reason = oneLine(d.humanReason ?? d.reason);
  }
  if (tracked) decision.state = serializeState(m);
  if (agent) {
    decision.agent = config[AGENT_ROLE[d.action]];
    decision.branch = s.ticket.branch;
  }
  if ((d.action === 'review' || d.action === 'fix') && builds) decision.buildTickets = builds.summary.active;
  for (const key of PASSTHROUGH) {
    if (d[key] !== undefined) decision[key] = d[key];
  }
  if (d.action === 'handoff') decision.markReady = handoff && s.pr?.draft === true;
  if (answerInBody) decision.answerInBody = true;
  Object.assign(decision, worktreeActions(s, d));
  // A queued decision records only what is already in hand (a result that came back, a dropped subagent), or
  // nothing when there is none.
  const held = saved ?? (returned ? { ...incoming, at: 0, run: null } : null);
  return {
    decision: withBuilds(decision, builds),
    queuedState: tracked && held ? serializeState(held) : null,
    builds,
  };
}

export function decide(raw, config, ctx = {}) {
  return evaluate(raw, config, ctx).decision;
}
