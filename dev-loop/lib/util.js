import { InputError, OVERRIDES } from './constants.js';

const MIN_SHA = 7;
const WORKTREE_PATH = /^\/(?:[^/]+\/)*\.wt\/(?!\.\.?$)[^/]+$/;

export function sameSha(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return true;
  return Math.min(x.length, y.length) >= MIN_SHA && (x.startsWith(y) || y.startsWith(x));
}

export function str(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

const PR_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;

// Why `text` is not a PR reference, or null with the parts in `ref`. The owner becomes a URL path segment, where "." and ".." would be resolved away.
function readRef(text) {
  const m = PR_REF.exec(String(text).trim());
  if (!m) return { problem: 'is not a PR reference like owner/repo#123' };
  if (/^\.+$/.test(m[1])) return { problem: 'has an invalid owner' };
  return { ref: { owner: m[1], repo: m[2], number: Number(m[3]), key: `${m[1]}/${m[2]}#${Number(m[3])}` } };
}

export function parseRef(text) {
  const { ref, problem } = readRef(text);
  if (problem) throw new InputError(`"${text}" ${problem}`);
  return ref;
}

// The watcher's key for the PR (GitHub names are case-insensitive, so lower-cased), or null when the watcher would not take it, so one PR has one form.
export function parsePrRef(value) {
  if (typeof value !== 'string' || value !== value.trim()) return null;
  const url = PR_URL.exec(value);
  const { ref } = readRef((url ? `${url[1]}/${url[2]}#${url[3]}` : value).toLowerCase());
  if (!ref || ref.repo.endsWith('.git') || !Number.isSafeInteger(ref.number) || ref.number < 1) return null;
  return ref.key;
}

export function seconds(ms) {
  return Math.floor(ms / 1000);
}

export function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeTime(value, name) {
  if (value == null) return null;
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new InputError(`${name} must be an ISO date-time`);
  return t;
}

export function normalizeAnswer(raw, name = 'snapshot.answer') {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'string') return { text: raw, override: null };
  if (typeof raw !== 'object') throw new InputError(`${name} must be a string or { text, override }`);
  const override = raw.override ?? null;
  if (override !== null && !OVERRIDES.includes(override)) {
    throw new InputError(`${name}.override must be one of ${OVERRIDES.join(', ')}`);
  }
  const text = typeof raw.text === 'string' ? raw.text : '';
  if (!text && !override) return null;
  return { text, override };
}

export function normalizeWorktree(raw, name = 'snapshot.worktree') {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new InputError(`${name} must be an object or null`);
  const path = str(raw.path);
  if (!path) throw new InputError(`${name}.path is required`);
  if (typeof raw.exists !== 'boolean') throw new InputError(`${name}.exists must be true or false`);
  return {
    path,
    exists: raw.exists,
    branch: str(raw.branch),
    head: str(raw.head),
    clean: raw.clean === true ? true : raw.clean === false ? false : null,
  };
}

export function badWorktreePath(path) {
  return WORKTREE_PATH.test(path) ? null : `the worktree path ${path} is not a directory under /.wt/`;
}

// Why a worktree is not safe to remove, or null: it must be clean, at `head` and on `branch`.
export function worktreeUnsafe(w, { head, headName, branch, branchName }) {
  if (w.clean !== true) return w.clean === false ? 'it has uncommitted or untracked changes' : 'its git status is unknown';
  if (!w.head) return 'its HEAD is unknown';
  if (!sameSha(w.head, head)) return `its HEAD ${w.head} is not ${headName} ${head ?? '(none)'}, so it may hold unpushed commits`;
  if (!branch || w.branch !== branch) {
    return `it has ${w.branch ?? 'a detached HEAD'} checked out, not ${branchName} ${branch ?? '(none)'}`;
  }
  return null;
}

// Keep or remove a finished worktree: `removeWorktree` when it is safe, else `keepWorktree` with the reason.
export function finishedWorktree(w, repo, check) {
  if (!w?.exists) return {};
  const reason = badWorktreePath(w.path) ?? (repo ? null : 'repo unknown') ?? worktreeUnsafe(w, check);
  if (reason) return { keepWorktree: { path: w.path, reason } };
  return { removeWorktree: { path: w.path, branch: check.branch, repo } };
}
