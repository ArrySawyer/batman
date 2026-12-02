// What changed on a PR since the last poll. Pure: `record` boils a snapshot down to what is compared (and saved), and
// `diffPr` compares the saved record with a fresh snapshot.
import { oneLine } from './text.js';

const REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
const DRAFT = 'PENDING';
const BODY_LIMIT = 160;

const bare = (login) => login.toLowerCase().replace(/\[bot\]$/, '');
const pair = (a, b) => [a, b].sort().join('|');

// `config` is the validated watch config (see settings.js).
function judge(config) {
  const skipped = new Set(config.ignoreAuthors.map(bare));
  const agents = new Set(config.agentAccounts.map(bare));
  const flips = new Set(config.ignoreMergeableFlips.map(([a, b]) => pair(a, b)));
  return {
    flips,
    // A person's item: not a bot, not on ignoreAuthors, and not one of the agents' marked comments. The marker only
    // counts from an agent account: anyone can type it, and it must not let them silence their own comment.
    person: (x) => !x.bot && !skipped.has(bare(x.author)) && !(agents.has(bare(x.author)) && x.body.trimStart().startsWith(config.agentMarker)),
    // The agent's empty COMMENTED review only wraps its inline replies.
    wrapper: (r) => agents.has(bare(r.author)) && r.state === 'COMMENTED' && r.body.trim() === '',
  };
}

const stateOf = (snap) => (snap.merged ? 'merged' : snap.state);

// The record kept in the state file: every review/comment id seen (counted or not, so changing `ignoreAuthors` later
// does not replay history), plus the head, state, mergeable_state and the last settled CI verdict of the head.
export function record(snap, prev = null) {
  return {
    head: snap.head,
    state: stateOf(snap),
    mergeable: snap.mergeable ?? prev?.mergeable ?? null,
    reviews: Object.fromEntries(snap.reviews.filter((r) => r.state !== DRAFT).map((r) => [r.id, r.state])),
    comments: snap.comments.map((c) => c.id),
    threadComments: snap.threadComments.map((c) => c.id),
    check: settled(snap.check) ? { head: snap.head, state: snap.check.state, failing: snap.check.failing } : prev?.check?.head === snap.head ? prev.check : null,
  };
}

// A verdict that is final for now; `pending` is not reported, only what it settles into.
const settled = (check) => check != null && check.state !== 'pending';
const verdict = (check) => (check ? `${check.state}:${check.failing.join(',')}` : null);

const paraphrase = (body) => oneLine(body, BODY_LIMIT);

// Returns { changes, next }: the changes to report and the record to save once they have been printed.
export function diffPr(prev, snap, config, now) {
  const { flips, person, wrapper } = judge(config);
  const changes = [];
  const add = (kind, extra) => changes.push({ pr: snap.key, kind, who: null, id: null, timestamp: snap.updatedAt ?? now, url: snap.url, body: '', ...extra });
  const next = record(snap, prev);

  if (prev.head !== snap.head) add('head', { id: snap.head, from: prev.head, to: snap.head });
  if (prev.state !== next.state) add('state', { id: next.state, from: prev.state, to: next.state });

  // mergeable_state is lazily computed, so it flaps (e.g. dirty <-> unknown) with no real change. A flip on the
  // ignore list keeps the last known state, so the flap back is not a change either.
  if (next.state === 'open' && snap.mergeable && prev.mergeable && snap.mergeable !== prev.mergeable) {
    if (flips.has(pair(snap.mergeable, prev.mergeable))) next.mergeable = prev.mergeable === 'unknown' ? snap.mergeable : prev.mergeable;
    else add('mergeable', { id: snap.mergeable, from: prev.mergeable, to: snap.mergeable });
  } else if (next.state !== 'open') next.mergeable = prev.mergeable;

  for (const r of snap.reviews) {
    if (r.state === DRAFT || prev.reviews[r.id] === r.state) continue;
    const known = r.id in prev.reviews;
    if (!person(r) || wrapper(r) || (known && !REVIEW_STATES.has(r.state))) continue;
    add('review', { who: r.author, id: r.id, timestamp: r.at ?? now, url: r.url ?? snap.url, body: paraphrase(r.body), from: known ? prev.reviews[r.id] : null, to: r.state });
  }
  const seenComments = new Set(prev.comments);
  for (const c of snap.comments) {
    if (!seenComments.has(c.id) && person(c)) add('comment', { who: c.author, id: c.id, timestamp: c.at ?? now, url: c.url ?? snap.url, body: paraphrase(c.body) });
  }
  const seenThread = new Set(prev.threadComments);
  for (const c of snap.threadComments) {
    if (!seenThread.has(c.id) && person(c)) add('thread_comment', { who: c.author, id: c.id, timestamp: c.at ?? now, url: c.url ?? snap.url, body: paraphrase(c.body) });
  }

  // The head's CI verdict (reader.js `aggregate`). A verdict that differs from the last one reported for this head
  // (none, on a new head) is news; a still-pending run keeps the previous record, so a re-run is quiet until it settles.
  if (settled(snap.check)) {
    const before = prev.check?.head === snap.head ? prev.check : null;
    if (verdict(snap.check) !== verdict(before)) {
      const failing = snap.check.failing;
      add('check', { id: snap.check.state, timestamp: snap.check.at ?? now, body: failing.length > 0 ? `failing: ${failing.join(', ')}` : '', failing, from: before?.state ?? null, to: snap.check.state });
    }
  }
  return { changes, next };
}

// Every field printed here can be influenced by a PR author or the gateway, so each goes through `oneLine`.
function describe(c) {
  const t = (x) => oneLine(x);
  const quote = c.body ? `: "${t(c.body)}"` : '';
  const sha = (x) => [...oneLine(x, 8)].slice(0, 7).join('');
  switch (c.kind) {
    case 'head': return `new commit ${sha(c.from)} -> ${sha(c.to)}`;
    case 'state': return `PR ${t(c.from)} -> ${t(c.to)}`;
    case 'mergeable': return `mergeable_state ${t(c.from)} -> ${t(c.to)}`;
    case 'review': return `review ${t(c.to)} by ${t(c.who)}${c.from ? ` (was ${t(c.from)})` : ''}${quote}`;
    case 'comment': return `comment by ${t(c.who)}${quote}`;
    case 'thread_comment': return `review-thread comment by ${t(c.who)}${quote}`;
    case 'check': return `CI ${t(c.to)}${c.from ? ` (was ${t(c.from)})` : ''}${c.failing.length > 0 ? `: ${c.failing.map(t).join(', ')}` : ''}`;
    default: return t(c.kind);
  }
}

// The summary block (and any notes about what could not be seen), then one JSON line with every change.
export function summarise(changes, now, notes = []) {
  const lines = [`pr-watch: ${changes.length} change${changes.length === 1 ? '' : 's'} at ${now}`];
  let current = null;
  for (const c of changes) {
    if (c.pr !== current) {
      current = c.pr;
      lines.push('', oneLine(c.pr));
    }
    lines.push(`  - ${describe(c)}  ${oneLine(c.url ?? '', 400)}`.trimEnd());
  }
  if (notes.length > 0) lines.push('', ...notes.map((n) => `note: ${oneLine(n, 300)}`));
  lines.push('', JSON.stringify({ source: 'pr-watch', at: now, changes }));
  return `${lines.join('\n')}\n`;
}
