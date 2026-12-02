// The loop's memory is one `state.json` per PR ticket (see issue-tracker-local.md), written by the dispatcher from a
// decision's `state`. Its top-level fields are the PR ticket's own loop state; `builds` holds one entry per build
// ticket, which the local adapter (local.js) splits out. Unknown keys are ignored, so a newer file still parses.
// `schemaVersion` says which layout wrote it; a file from a newer layout is refused rather than half read.
import { createHash } from 'node:crypto';
import { AGENT_ACTIONS, InputError } from './constants.js';

export const SCHEMA_VERSION = 1;
const RESUMES = ['build', 'review', 'fix'];
const TOKEN_RE = /^[A-Za-z0-9._/-]+$/;
const TOKENS = ['reviewed', 'stack', 'onto', 'up', 'rt', 'asked', 'answered', 'ar', 'base', 'rr'];
// `np` is the nit pass of the cycle: 0 none yet, 1 owed (a PASS review left nits; the fixer is running or queued),
// 2 done. It never repeats within a cycle.
// `fb` counts the feedback fix passes of the PR (the monitor's, for people's comments); it is never reset.
const COUNTS = ['redo', 'at', 'ciw', 'ans', 'np', 'fb'];
// Why the loop stopped for good: handed off (ready to merge) or dropped at a person's request.
export const ENDS = Object.freeze(['handoff', 'skip']);

function end(value) {
  return ENDS.includes(value) ? value : null;
}

// The PR ticket's loop state with nothing recorded yet.
export function freshState() {
  return {
    cycle: 1,
    round: 0,
    verdict: null,
    reviewed: null,
    bad: 0,
    resume: null,
    stack: null,
    onto: null,
    up: null,
    rt: null,
    asked: null,
    answered: null,
    ar: null,
    base: null,
    rr: null,
    end: null,
    reason: null,
    run: null,
    redo: 0,
    at: 0,
    ciw: 0,
    ans: 0,
    np: 0,
    fb: 0,
  };
}

export function fingerprint(text) {
  return createHash('sha1').update(String(text).trim()).digest('hex').slice(0, 10);
}

function toCount(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function token(value) {
  return typeof value === 'string' && value !== '-' && TOKEN_RE.test(value) ? value : null;
}

// The fields of a state object, or null when there is none. A newer `schemaVersion` is refused.
export function fieldsOf(raw, name) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new InputError(`${name} must be an object`);
  const version = raw.schemaVersion ?? SCHEMA_VERSION;
  if (!Number.isInteger(version) || version < 1) throw new InputError(`${name}.schemaVersion must be a positive integer`);
  if (version > SCHEMA_VERSION) {
    throw new InputError(`${name}.schemaVersion ${version} is newer than this dev-loop understands (${SCHEMA_VERSION})`);
  }
  return raw;
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 300) : null;
}

// The PR ticket's state from its `state.json` object (without `builds`), or null when there is none.
export function parseState(raw) {
  const fields = fieldsOf(raw, 'state');
  if (!fields) return null;
  const base = freshState();
  const verdict = String(fields.verdict ?? '').toUpperCase();
  const m = {
    ...base,
    cycle: Math.max(1, toCount(fields.cycle, base.cycle)),
    round: toCount(fields.round, base.round),
    verdict: verdict === 'PASS' || verdict === 'FAIL' ? verdict : null,
    bad: toCount(fields.bad, base.bad),
    resume: RESUMES.includes(fields.resume) ? fields.resume : null,
  };
  for (const key of TOKENS) m[key] = token(fields[key]);
  m.end = end(fields.end);
  m.reason = text(fields.reason);
  m.run = AGENT_ACTIONS.includes(fields.run) ? fields.run : null;
  for (const key of COUNTS) m[key] = toCount(fields[key], 0);
  return m;
}

// The PR ticket's state as the object to write to `state.json`: `schemaVersion`, cycle and round always, every
// other field only when set.
export function serializeState(state) {
  if (!state || typeof state !== 'object') throw new InputError('loop state must be an object');
  const m = { ...freshState(), ...state };
  const out = { schemaVersion: SCHEMA_VERSION, cycle: toCount(m.cycle, 1) || 1, round: toCount(m.round, 0) };
  if (m.verdict === 'PASS' || m.verdict === 'FAIL') out.verdict = m.verdict;
  if (token(m.reviewed)) out.reviewed = m.reviewed;
  if (toCount(m.bad, 0) > 0) out.bad = toCount(m.bad, 0);
  if (RESUMES.includes(m.resume)) out.resume = m.resume;
  for (const key of TOKENS.slice(1)) if (token(m[key])) out[key] = m[key];
  if (end(m.end)) out.end = m.end;
  if (text(m.reason)) out.reason = text(m.reason);
  if (AGENT_ACTIONS.includes(m.run)) out.run = m.run;
  for (const key of COUNTS) if (toCount(m[key], 0) > 0) out[key] = toCount(m[key], 0);
  return out;
}

// A build ticket's state (its entry in `builds`): re-dispatches, its dispatch stamp, its questions, the PR-branch
// commit that holds it once built, whether a person dropped it, and why it needs one.
export function freshBuildState() {
  return { redo: 0, at: 0, asked: null, answered: null, built: null, end: null, reason: null };
}

export function parseBuildState(raw) {
  const fields = fieldsOf(raw, 'build state');
  if (!fields) return null;
  return {
    redo: toCount(fields.redo, 0),
    at: toCount(fields.at, 0),
    asked: token(fields.asked),
    answered: token(fields.answered),
    built: token(fields.built),
    end: fields.end === 'skip' ? 'skip' : null,
    reason: text(fields.reason),
  };
}

export function serializeBuildState(state) {
  const n = { ...freshBuildState(), ...state };
  const out = { schemaVersion: SCHEMA_VERSION, redo: toCount(n.redo, 0) };
  if (toCount(n.at, 0) > 0) out.at = toCount(n.at, 0);
  for (const key of ['asked', 'answered', 'built']) if (token(n[key])) out[key] = n[key];
  if (n.end === 'skip') out.end = 'skip';
  if (text(n.reason)) out.reason = text(n.reason);
  return out;
}
