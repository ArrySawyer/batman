import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError, MAX_LOOPS } from './constants.js';

// Every comment, reply and review body an agent writes on a PR starts with this, so people's comments can be told
// apart from the agents' (they share one GitHub account). The shipped value lives in config.json; this is the fallback.
export const DEFAULT_MARKER = '🤖 dev-loop';
export const DEFAULT_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'config.json');

function agentSpec(value, name) {
  if (!value || typeof value.model !== 'string' || value.model === '') {
    throw new InputError(`config.${name}.model must be a non-empty string`);
  }
  return { provider: typeof value.provider === 'string' ? value.provider : null, model: value.model };
}

function positiveInt(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new InputError(`config.${name} must be a positive integer`);
  return value;
}

function nonNegativeInt(value, name) {
  if (!Number.isInteger(value) || value < 0) throw new InputError(`config.${name} must be a non-negative integer`);
  return value;
}

function nonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new InputError(`config.${name} must be a non-empty string`);
  return value.trim();
}

function stringList(value, name) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.trim() === '')) {
    throw new InputError(`config.${name} must be a list of non-empty strings`);
  }
  return value.map((v) => v.trim());
}

// Minutes between the PR watcher's polls (pr-watch takes seconds, at least 60).
function sweepMinutes(value) {
  if (!Number.isInteger(value) || value < 1 || value > 60) throw new InputError('config.sweepMinutes must be a whole number of minutes from 1 to 60');
  return value;
}

function bool(value, name) {
  if (typeof value !== 'boolean') throw new InputError(`config.${name} must be true or false`);
  return value;
}

const FAMILY_RE = /(?:^|[^a-z])(opus|sonnet|fable|haiku)(?:[^a-z]|$)/;

export function modelFamily(model) {
  const name = String(model).toLowerCase().replace(/\[[^\]]*\]/g, '').trim();
  const family = FAMILY_RE.exec(name);
  return family ? `claude-${family[1]}` : name;
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new InputError('config must be an object');
  const builder = agentSpec(raw.builder, 'builder');
  const reviewer = agentSpec(raw.reviewer, 'reviewer');
  const fixer = raw.fixer ? agentSpec(raw.fixer, 'fixer') : builder;
  for (const [name, other] of [['builder', builder], ['fixer', fixer]]) {
    if (modelFamily(reviewer.model) === modelFamily(other.model)) {
      throw new InputError(`config.reviewer must use a different model from config.${name}, whatever the provider`);
    }
  }
  // The review's four single-subject sub-agents. Unset, they run on the reviewer's model; this one may match the builder's.
  const specialist = raw.specialist ? agentSpec(raw.specialist, 'specialist') : reviewer;
  const maxRounds = positiveInt(raw.maxRounds ?? 3, 'maxRounds');
  if (maxRounds > MAX_LOOPS) {
    throw new InputError(`config.maxRounds must be at most ${MAX_LOOPS}: there are only ${MAX_LOOPS} review loops to show`);
  }
  return {
    builder,
    reviewer,
    specialist,
    fixer,
    maxRounds,
    maxParallel: raw.maxParallel == null ? null : positiveInt(raw.maxParallel, 'maxParallel'),
    ciGraceMinutes: nonNegativeInt(raw.ciGraceMinutes ?? 10, 'ciGraceMinutes'),
    ciPendingMinutes: positiveInt(raw.ciPendingMinutes ?? 30, 'ciPendingMinutes'),
    inFlightMinutes: nonNegativeInt(raw.inFlightMinutes ?? 60, 'inFlightMinutes'),
    maxRedispatches: nonNegativeInt(raw.maxRedispatches ?? 2, 'maxRedispatches'),
    ciRerun: bool(raw.ciRerun ?? false, 'ciRerun'),
    maxFeedbackFixes: nonNegativeInt(raw.maxFeedbackFixes ?? 3, 'maxFeedbackFixes'),
    sweepMinutes: sweepMinutes(raw.sweepMinutes ?? 15),
    agentMarker: nonEmptyString(raw.agentMarker ?? DEFAULT_MARKER, 'agentMarker'),
    ignoreAuthors: stringList(raw.ignoreAuthors ?? [], 'ignoreAuthors'),
  };
}

export function loadConfig(path = DEFAULT_CONFIG_PATH) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new InputError(`cannot read config ${path}: ${err.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new InputError(`config ${path} is not valid JSON: ${err.message}`);
  }
  return validateConfig(raw);
}
