// Pending human feedback on a PR: what people (anyone but the agents) wrote that no agent has answered yet. Pure:
// the dispatcher reads the PR's review threads, reviews and conversation comments through the GitHub gateway
// (every page) and passes them in; this only sorts them. It does not judge whether a comment is simple to fix.
//
// The agents share one GitHub account, so authorship cannot tell them apart from people. The marker is a
// convention, not a guarantee: a comment, reply or review body starting with `config.agentMarker` is an agent's,
// whoever really wrote it (a person who starts a comment with the marker is treated as an agent and not heard).
//
// An agent comment answers a person's only when it says so: a `Re:` line (on its own line, or right after the marker)
// naming the comment, one reference per answered item: a numeric id (an inline or conversation comment), a URL or a
// markdown link to it, `review:<id>` for a review body, or, inside a review thread, `feedback` for every person's
// comment before it in that thread. The references end at the first word that is none of these ("Re: 99 thanks").
// A marked comment that merely comes later (the reviewer's finding, the loop fixer's "Fixed in ...") answers nothing,
// and a comment posted while a fixer was working is not named, so it stays pending.
//
// The gateway's login and `author_association` formats were checked on real PRs (`OWNER` for the repo owner, `MEMBER`
// and `NONE` seen on another); real bot logins are not all known, so `ignoreAuthors` may need extending (README).
import { InputError } from './constants.js';
import { str } from './util.js';

// Review states that are never feedback: an unsubmitted draft; and an approval or a dismissed review (an LGTM
// is not something to answer; it is reported in `ignored` when it has a body).
const DRAFT = 'PENDING';
const NOT_FEEDBACK = ['APPROVED', 'DISMISSED'];
// `author_association` values that are not part of the team; anything else (or absent) is accepted.
const OUTSIDERS = ['NONE', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'MANNEQUIN'];
const FEEDBACK_TAG = 'feedback';

// The gateway's raw `pull_request_read` outputs are accepted as they are, next to the normalised shape (README):
// `get_review_comments` gives `{ review_threads: [...], pageInfo, totalCount }` (thread comments have no numeric
// `id`: it is the number after `discussion_r` in `html_url`), `get_reviews` and `get_comments` give arrays with
// `user.login`, `html_url`, `created_at`/`submitted_at`, `author_association`.
function list(value, name, wrapKey) {
  if (value == null) return [];
  const inner = !Array.isArray(value) && wrapKey && Array.isArray(value[wrapKey]) ? value[wrapKey] : value;
  if (!Array.isArray(inner)) throw new InputError(`feedback.${name} must be an array`);
  return inner;
}

// `threads` is the `review_threads` array, one `get_review_comments` result, or a list of such results (pages). A
// partial read is refused: when the last page still says `hasNextPage: true`, the threads after it were never read,
// and "nothing pending" would be a lie.
function threadList(value) {
  const items = list(value, 'threads', 'review_threads');
  const pages = Array.isArray(value) ? items.filter((x) => x && !Array.isArray(x) && Array.isArray(x.review_threads)) : [value];
  const info = pages.at(-1)?.pageInfo;
  if ((info?.hasNextPage ?? info?.has_next_page) === true) {
    throw new InputError('feedback.threads: the last page still has pageInfo.hasNextPage true; read every page (after = the last endCursor) before running feedback');
  }
  return items.flatMap((x) => (x && !Array.isArray(x) && Array.isArray(x.review_threads) ? x.review_threads : [x]));
}

const URL_ID = /(?:discussion_r|issuecomment-|pullrequestreview-)(\d+)/;

function authorOf(raw, where) {
  const login = typeof raw === 'string' ? raw : raw?.login;
  if (typeof login !== 'string' || login === '') throw new InputError(`${where}.author (a login) is required`);
  const type = typeof raw === 'object' && raw ? String(raw.type ?? raw.__typename ?? '') : '';
  return { login, bot: /\[bot\]$/i.test(login) || type.toLowerCase() === 'bot' };
}

function idOf(raw, where, url = null) {
  if ((typeof raw !== 'string' && typeof raw !== 'number') || raw === '') {
    const derived = typeof url === 'string' ? URL_ID.exec(url) : null;
    if (derived) return derived[1];
    throw new InputError(`${where}.id is required`);
  }
  return String(raw);
}

function timeOf(value) {
  const t = value == null ? NaN : Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

function entry(raw, where, timeKey) {
  if (!raw || typeof raw !== 'object') throw new InputError(`${where} must be an object`);
  const author = authorOf(raw.author ?? raw.user, where);
  const association = str(raw.authorAssociation ?? raw.author_association);
  const url = str(raw.url ?? raw.html_url);
  const when = raw[timeKey] ?? raw[timeKey === 'createdAt' ? 'created_at' : 'submitted_at'];
  return {
    id: idOf(raw.id, where, url),
    author: author.login,
    bot: author.bot,
    association: association ? association.toUpperCase() : null,
    body: typeof raw.body === 'string' ? raw.body : '',
    url,
    at: timeOf(when),
    createdAt: str(when),
    path: str(raw.path),
    line: raw.line ?? raw.original_line ?? raw.originalLine ?? null,
    state: typeof raw.state === 'string' ? raw.state.toUpperCase() : null,
  };
}

// A thread can come back on several pages (its comments split across them): merge by id, keeping each comment
// once and the order the pages gave.
function mergeThreads(raw) {
  const merged = new Map();
  threadList(raw).forEach((t, i) => {
    const where = `feedback.threads[${i}]`;
    if (!t || typeof t !== 'object') throw new InputError(`${where} must be an object`);
    const id = idOf(t.id, where);
    const comments = list(t.comments, `${where}.comments`).map((c, j) => entry(c, `${where}.comments[${j}]`, 'createdAt'));
    const seen = merged.get(id);
    const resolved = (t.resolved ?? t.isResolved ?? t.is_resolved) === true;
    const outdated = (t.outdated ?? t.isOutdated ?? t.is_outdated) === true;
    const path = str(t.path) ?? comments.find((c) => c.path)?.path ?? null;
    const line = t.line ?? t.originalLine ?? t.original_line ?? comments.find((c) => c.line != null)?.line ?? null;
    if (!seen) {
      merged.set(id, { id, resolved, outdated, path, line, comments });
      return;
    }
    seen.resolved = seen.resolved || resolved;
    seen.outdated = seen.outdated || outdated;
    seen.path ??= path;
    seen.line ??= line;
    const have = new Set(seen.comments.map((c) => c.id));
    for (const c of comments) if (!have.has(c.id)) seen.comments.push(c);
  });
  const threads = [...merged.values()];
  for (const t of threads) if (t.comments.every((c) => c.at !== null)) t.comments.sort((a, b) => a.at - b.at);
  return threads;
}

function dedupe(items) {
  const seen = new Set();
  return items.filter((x) => (seen.has(x.id) ? false : seen.add(x.id)));
}

const REFERENCE = /^(?:feedback|#?\d+|review:\d+|https?:\/\/\S+)$/i;

// What an agent comment says it answers: the references of its `Re:` lines, lowercased (`feedback`, ids, `review:<id>`,
// URLs). A line `Re:` starts a line, or follows the marker on the first line. Markdown links count as their URL, and
// the references stop at the first word that is not one.
function referencesOf(body, marker) {
  const refs = new Set();
  const text = body.trimStart();
  const lines = (text.startsWith(marker) ? text.slice(marker.length) : text).split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*Re:\s*(.+)$/i.exec(line);
    if (!m) continue;
    for (const raw of m[1].replace(/\[[^\]]*\]\(([^)\s]+)\)/g, '$1').split(/[\s,]+/)) {
      const t = raw.replace(/[.;:)\]]+$/, '');
      if (!REFERENCE.test(t)) break;
      refs.add(t.replace(/^#/, '').toLowerCase());
    }
  }
  return refs;
}

export function pendingFeedback(raw, config) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('feedback input must be a JSON object');
  const marker = config.agentMarker;
  const skipped = new Set((config.ignoreAuthors ?? []).map((a) => a.toLowerCase()));
  const isAgent = (c) => c.body.trimStart().startsWith(marker);
  // A review body and a conversation comment can share a numeric id, so a review body is named by its URL or
  // `review:<id>`, never by a bare number.
  const answers = (agent, c, kind) => {
    const refs = referencesOf(agent.body, marker);
    const byId = kind === 'review' ? `review:${c.id}` : c.id;
    return refs.has(byId.toLowerCase()) || (c.url !== null && refs.has(c.url.toLowerCase()));
  };
  const pending = [];
  const ignored = [];

  // Why this author is not a person to hear, or null: a bot, an author on `ignoreAuthors`, or outside the team.
  const reasonToIgnore = (c) => {
    if (c.bot) return 'bot account';
    if (skipped.has(c.author.toLowerCase().replace(/\[bot\]$/, ''))) return 'author in ignoreAuthors';
    if (c.association && OUTSIDERS.includes(c.association)) return `author_association ${c.association}`;
    return null;
  };
  const take = (c, item) => {
    const reason = reasonToIgnore(c);
    if (reason) ignored.push({ id: c.id, kind: item.kind, author: c.author, url: c.url, reason });
    else pending.push({ ...item, id: c.id, author: c.author, body: c.body.trim(), url: c.url, createdAt: c.createdAt });
  };

  // Inline review threads: skip resolved ones. A person's comment is answered by a later agent comment in the same
  // thread that names it (`Re: <id or URL>`) or says `Re: feedback`; any other marked comment answers nothing.
  for (const t of mergeThreads(raw.threads)) {
    if (t.resolved) continue;
    t.comments.forEach((c, i) => {
      if (isAgent(c)) return;
      const later = t.comments.slice(i + 1).filter(isAgent);
      if (later.some((a) => referencesOf(a.body, marker).has(FEEDBACK_TAG) || answers(a, c, 'inline'))) return;
      take(c, { kind: 'inline', path: t.path, line: t.line, outdated: t.outdated, threadId: t.id });
    });
  }

  // Conversation comments have no thread: an agent *conversation* comment answers one only by naming it. Review
  // bodies are answered the same way (an agent review is a pass of its own, not a reply).
  const conversation = dedupe(list(raw.comments, 'comments', 'comments').map((c, i) => entry(c, `feedback.comments[${i}]`, 'createdAt')));
  const replies = conversation.filter(isAgent);
  const answered = (c, kind) => replies.some((a) => answers(a, c, kind));
  const whole = { path: null, line: null, outdated: false, threadId: null };

  for (const r of dedupe(list(raw.reviews, 'reviews', 'reviews').map((r, i) => entry(r, `feedback.reviews[${i}]`, 'submittedAt')))) {
    if (r.state === DRAFT || r.body.trim() === '' || isAgent(r)) continue;
    if (NOT_FEEDBACK.includes(r.state)) {
      ignored.push({ id: r.id, kind: 'review', author: r.author, url: r.url, reason: `review state ${r.state}` });
    } else if (!answered(r, 'review')) take(r, { kind: 'review', ...whole });
  }

  for (const c of conversation) {
    if (isAgent(c) || c.body.trim() === '' || answered(c, 'conversation')) continue;
    take(c, { kind: 'conversation', ...whole });
  }

  return { pending, count: pending.length, ignored };
}
