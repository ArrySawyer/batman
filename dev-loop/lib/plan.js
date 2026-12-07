import { AGENT_ACTIONS, InputError, isClosed } from './constants.js';
import { evaluate, isHandedOff } from './decide.js';
import { cyclicIds } from './graph.js';

const PRIORITY = { update_base: 0, fix: 0, review: 0, build: 1 };

function openBlockerIds(snapshot) {
  const blockers = Array.isArray(snapshot?.blockers) ? snapshot.blockers : [];
  return blockers.filter((b) => b && !isClosed(b) && String(b.prState ?? '').toLowerCase() !== 'merged').map((b) => b.id);
}

// PR tickets on a blocking cycle between PR tickets.
export function findCycles(snapshots) {
  const graph = new Map();
  for (const s of snapshots) if (s?.ticket?.id) graph.set(s.ticket.id, openBlockerIds(s));
  return cyclicIds(graph);
}

// A blocker in this plan is handed off when its own snapshot says so (needs-human with end=handoff).
function withHandedOffBlockers(snapshots) {
  const handedOff = new Map();
  for (const s of snapshots) if (s?.ticket?.id) handedOff.set(s.ticket.id, isHandedOff(s));
  return snapshots.map((s) => {
    if (!s || !Array.isArray(s.blockers)) return s;
    return { ...s, blockers: s.blockers.map((b) => (b && handedOff.has(b.id) ? { ...b, handedOff: handedOff.get(b.id) } : b)) };
  });
}

function queue(d, held) {
  d.queued = true;
  d.setStatus = null;
  d.state = held.state ?? null;
  delete d.answerConsumed;
  delete d.handoffUpdated;
  delete d.recreateWorktree;
}

export function plan(input, config) {
  const raw = Array.isArray(input) ? input : input?.tickets;
  if (!Array.isArray(raw)) throw new InputError('plan input must be an array of PR ticket snapshots or { tickets: [...] }');
  const snapshots = withHandedOffBlockers(raw);
  const blocking = new Set(snapshots.flatMap((s) => openBlockerIds(s)));
  const ctx = {
    now: Array.isArray(input) ? undefined : input.now,
    planIds: new Set(snapshots.map((s) => s?.ticket?.id).filter(Boolean)),
    cyclic: findCycles(snapshots),
  };
  const decisions = [];
  const candidates = [];
  snapshots.forEach((snapshot) => {
    const { decision, queuedState, builds } = evaluate(snapshot, config, ctx);
    decision.inFlight = decision.inFlight === true;
    decisions.push(decision);
    const blocks = blocking.has(decision.ticket) ? 0 : 1;
    candidates.push({ d: decision, held: { state: queuedState }, blocks });
    (builds?.results ?? []).forEach((r, i) => {
      candidates.push({ d: decision.builds[i], held: { state: r.queuedState }, blocks });
    });
  });
  const inFlight = candidates.filter(({ d }) => d.inFlight).length;
  const slots = config.maxParallel == null ? null : Math.max(0, config.maxParallel - inFlight);
  const chosen = candidates
    .map((c, order) => ({ ...c, order }))
    .filter(({ d }) => !d.inFlight && AGENT_ACTIONS.includes(d.action))
    .sort((a, b) => PRIORITY[a.d.action] - PRIORITY[b.d.action] || a.blocks - b.blocks || a.order - b.order)
    .slice(0, slots ?? Infinity);
  const dispatched = new Set(chosen.map(({ d }) => d));
  for (const { d, held } of candidates) {
    if (!d.inFlight && AGENT_ACTIONS.includes(d.action) && !dispatched.has(d)) queue(d, held);
  }
  const dispatch = chosen.map(({ d }) => d.ticket);
  return {
    decisions,
    dispatch,
    inFlight,
    slots,
    watch: decisions.filter((d) => d.waitingOnCi === true || d.action === 'retarget' || d.waitsFor).map((d) => d.ticket),
    problems: decisions.flatMap((d) => d.problems ?? []),
    // Not done while a draft PR is to be opened (the next plan, once it is open, may dispatch its first review) or a
    // ticket was just promoted to ready (the next plan builds it).
    done: inFlight === 0 && dispatch.length === 0 && !decisions.some((d) => d.openPr || d.promoted),
  };
}
