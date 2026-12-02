// Reads one PR through the gateway's read tool and normalises it into the facts the watcher compares. It only makes the
// five reads of the allowlist, and expects the gateway's shapes exactly: a missing field is an error, never a guess.
import { METHODS, TOOL } from './allowlist.js';
import { oneLine } from './text.js';

const PER_PAGE = 100;
const MAX_PAGES = 50;

// A check run that has concluded like this is a failure of the head's CI; skipped and neutral are neither.
const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'action_required']);

export class ReadError extends Error {}

const isBot = (login) => /\[bot\]$/i.test(login);

const text = (value, what) => {
  if (typeof value !== 'string' || value === '') throw new ReadError(`${what} is missing`);
  return value;
};

// A review or conversation comment: `user.login`, a numeric `id`.
function item(raw, what) {
  if (!raw || typeof raw !== 'object') throw new ReadError(`a ${what} is not an object`);
  if (raw.id == null || raw.id === '') throw new ReadError(`a ${what} has no id`);
  // GitHub sends `user: null` for a deleted account and shows it as "ghost". A `user` that is absent altogether is not
  // that: it is a shape this reader does not know, and stays an error.
  const author = raw.user === null ? 'ghost' : text(raw.user?.login, `a ${what}'s user.login`);
  return {
    id: String(raw.id),
    author,
    bot: isBot(author),
    body: typeof raw.body === 'string' ? raw.body : '',
    url: raw.html_url ?? null,
    at: raw.submitted_at ?? raw.created_at ?? null,
    state: typeof raw.state === 'string' ? raw.state.toUpperCase() : null,
  };
}

// A review-thread comment has no numeric id and a plain-string `author`; its id is the discussion_r number in its URL.
function threadItem(raw) {
  if (!raw || typeof raw !== 'object') throw new ReadError('a review-thread comment is not an object');
  const author = text(raw.author, "a review-thread comment's author");
  const id = /discussion_r(\d+)/.exec(typeof raw.html_url === 'string' ? raw.html_url : '')?.[1];
  if (!id) throw new ReadError('a review-thread comment has no discussion_r number in its html_url');
  return { id, author, bot: isBot(author), body: typeof raw.body === 'string' ? raw.body : '', url: raw.html_url, at: raw.created_at ?? null, state: null };
}

const listOf = (data, what) => {
  if (!Array.isArray(data)) throw new ReadError(`${what} did not return a list`);
  return data;
};

const time = (run) => Date.parse(run.completed_at ?? run.started_at ?? '') || 0;

// The head's CI as one verdict. Only the latest run of each check name counts (a re-run replaces the run before it):
// `pending` while any of them is not completed, else `failure` if any failed, else `success`.
export function aggregate(runs) {
  if (runs.length === 0) return null;
  const latest = new Map();
  for (const run of runs) {
    const name = text(run?.name, 'a check run name');
    text(run.status, `check run "${oneLine(name, 60)}" status`);
    const had = latest.get(name);
    if (!had || time(run) > time(had) || (time(run) === time(had) && Number(run.id) > Number(had.id))) latest.set(name, run);
  }
  const current = [...latest.values()];
  const failing = current.filter((r) => r.status === 'completed' && FAILED.has(String(r.conclusion).toLowerCase())).map((r) => r.name).sort();
  const pending = current.some((r) => r.status !== 'completed');
  return {
    state: pending ? 'pending' : failing.length > 0 ? 'failure' : 'success',
    failing,
    at: current.map((r) => r.completed_at ?? r.started_at).filter(Boolean).sort().at(-1) ?? null,
  };
}

// `perPage` is the page size asked for; a page with fewer rows than that is the last one.
export function createReader({ client, perPage = PER_PAGE }) {
  const read = (method, ref, extra = {}) => client.callTool(TOOL, { method: METHODS[method], owner: ref.owner, repo: ref.repo, pullNumber: ref.number, ...extra });

  async function pages(method, ref, what) {
    const out = [];
    const seen = new Set();
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const rows = listOf(await read(method, ref, { page, perPage }), METHODS[method]);
      const fresh = rows.map((r) => item(r, what)).filter((r) => !seen.has(r.id));
      for (const r of fresh) seen.add(r.id);
      out.push(...fresh);
      // A gateway that ignored `page` repeats itself; stop rather than loop.
      if (rows.length < perPage || fresh.length === 0) return out;
    }
    throw new ReadError(`${METHODS[method]} for ${ref.key} has more than ${MAX_PAGES * perPage} entries; refusing a partial read`);
  }

  // Returns the comments of every thread, plus notes on what could not be seen.
  async function threadComments(ref) {
    const out = new Map();
    const notes = [];
    let after;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const data = await read('reviewComments', ref, { perPage, ...(after ? { after } : {}) });
      for (const thread of listOf(data?.review_threads, 'get_review_comments')) {
        const name = oneLine(thread?.id, 40);
        if (!Array.isArray(thread?.comments)) {
          notes.push(`${ref.key}: review thread ${name} has no comments list; skipped`);
          continue;
        }
        for (const raw of thread.comments) {
          const c = threadItem(raw);
          out.set(c.id, c);
        }
        if (thread.total_count > thread.comments.length) notes.push(`${ref.key}: review thread ${name} has ${thread.total_count} comments but ${thread.comments.length} were returned; later replies cannot be seen`);
      }
      if (!data.pageInfo?.hasNextPage) return { comments: [...out.values()], notes };
      after = data.pageInfo.endCursor;
      if (!after) throw new ReadError(`get_review_comments for ${ref.key} says there is another page but gave no cursor`);
    }
    throw new ReadError(`get_review_comments for ${ref.key} has too many pages; refusing a partial read`);
  }

  async function checks(ref) {
    const runs = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const data = await read('checkRuns', ref, { page, perPage });
      const rows = listOf(data?.check_runs, 'get_check_runs');
      runs.push(...rows);
      if (rows.length < perPage || runs.length >= data.total_count) return aggregate(runs);
    }
    throw new ReadError(`get_check_runs for ${ref.key} has too many pages; refusing a partial read`);
  }

  return {
    async snapshot(ref) {
      const pr = await read('pr', ref);
      const head = pr?.head?.sha;
      if (typeof head !== 'string' || head === '') throw new ReadError(`${ref.key}: the PR read has no head sha`);
      const threads = await threadComments(ref);
      return {
        key: ref.key,
        url: pr.html_url ?? null,
        head,
        state: String(pr.state ?? '').toLowerCase(),
        merged: pr.merged === true,
        mergeable: typeof pr.mergeable_state === 'string' ? pr.mergeable_state.toLowerCase() : null,
        updatedAt: pr.updated_at ?? null,
        reviews: await pages('reviews', ref, 'review'),
        comments: await pages('comments', ref, 'comment'),
        threadComments: threads.comments,
        check: await checks(ref),
        notes: threads.notes,
      };
    },
  };
}
