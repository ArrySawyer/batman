// The state file: what the last poll saw. It lives under the user's state directory, never in a repo, and is replaced
// atomically (random temp name opened exclusively, fsynced, then renamed) so a crash leaves the old file or the new one.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../constants.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const VERSION = 2;

// The real path of `path` when it may not exist yet: the deepest existing ancestor is resolved, the rest appended.
function realish(path) {
  const rest = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(current), ...rest.reverse());
    } catch (err) {
      if (err.code !== 'ENOENT' || dirname(current) === current) throw err;
      rest.push(basename(current));
      current = dirname(current);
    }
  }
}

export function assertOutsideRepo(path) {
  const full = realish(path);
  const root = realpathSync(REPO_ROOT);
  if (full === root || full.startsWith(root + sep)) throw new InputError(`the state file ${full} is inside the repo; set PR_WATCH_STATE_FILE to a path outside it`);
}

// The state directory, created private. A directory that already exists keeps its mode, so it is checked: it must be
// ours and closed to everyone else, or another user could swap the state or the lock file under us.
function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = statSync(dir);
  if (!info.isDirectory()) throw new InputError(`the state directory ${dir} is not a directory`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new InputError(`the state directory ${dir} is not owned by you`);
  if ((info.mode & 0o022) !== 0) throw new InputError(`the state directory ${dir} is writable by others (mode ${(info.mode & 0o777).toString(8)}): run chmod 700 ${dir}`);
}

// null when there is no usable baseline: no file, an empty one (a crash before it was flushed), or one that does not
// parse. The caller then records a fresh baseline, and `warn` says why.
export function loadState(path, warn = () => {}) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new InputError(`cannot read the state file ${path}: ${err.message}`);
  }
  try {
    if (text.trim() === '') throw new Error('it is empty');
    const state = JSON.parse(text);
    if (state?.version !== VERSION || typeof state.prs !== 'object' || state.prs === null) throw new Error('unexpected shape');
    return state;
  } catch (err) {
    warn(`pr-watch: the state file ${path} is unusable (${err.message}); starting from a fresh baseline, so changes made while it was missing are not reported\n`);
    return null;
  }
}

function syncDir(dir) {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // not every platform lets a directory be fsynced
  }
}

export function saveState(path, prs) {
  const dir = dirname(path);
  privateDir(dir);
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    // 'wx' fails if anything, a symlink included, is already at the name.
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify({ version: VERSION, prs }, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    syncDir(dir);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function holder(path) {
  try {
    return Number.parseInt(readFileSync(path, 'utf8'), 10);
  } catch {
    return Number.NaN; // gone since we looked
  }
}

// Creates `path` holding our pid, exclusively, and never visible empty: the pid is written to a private temp file that is
// then hard-linked to `path`, which fails with EEXIST if anything is there. A half-written lock cannot be mistaken for a
// stale one.
function createPidFile(path) {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, `${process.pid}\n`);
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// One watcher per state file: a pid file next to it. A lock whose process is gone is taken over. Returns a release function.
export function acquireLock(statePath) {
  privateDir(dirname(statePath));
  const lock = `${statePath}.lock`;
  const who = (pid) => (Number.isInteger(pid) ? ` (pid ${pid})` : '');
  const busy = (pid) => new InputError(`another pr-watch${who(pid)} is already using ${statePath}; if it is not running, delete ${lock}`);
  const release = () => rmSync(lock, { force: true });
  try {
    createPidFile(lock);
    return release;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const pid = holder(lock);
  if (Number.isInteger(pid) && alive(pid)) throw busy(pid);
  // The lock is stale. Starters that all saw it must not each delete the others' fresh locks and all win, so the takeover
  // is serialised by a second exclusive file, and what is found stale is checked again once it is held. A starter that
  // creates the lock after the delete wins; the takeover then finds it exists and gives way.
  const guard = `${lock}.takeover`;
  try {
    createPidFile(guard);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new InputError(`another pr-watch${who(holder(guard))} is taking over ${lock}; if it is not running, delete ${guard}`);
  }
  try {
    const now = holder(lock);
    if (Number.isInteger(now) && alive(now)) throw busy(now);
    rmSync(lock, { force: true });
    try {
      createPidFile(lock);
    } catch (err) {
      if (err.code === 'EEXIST') throw busy(holder(lock));
      throw err;
    }
    return release;
  } finally {
    rmSync(guard, { force: true });
  }
}
