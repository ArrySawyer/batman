import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, modelFamily, validateConfig } from '../lib/config.js';

const builder = { provider: 'p', model: 'a' };
const reviewer = { provider: 'p', model: 'b' };

test('the shipped config is valid, caps at 3 rounds, has no parallelism cap, and reviews on a different model', () => {
  const config = loadConfig();
  assert.equal(config.maxRounds, 3);
  assert.equal(config.minRounds, undefined, 'no floor: a clean review stops the loop, maxRounds caps the fix passes');
  assert.equal(config.maxParallel, null);
  assert.equal(config.builder.model, 'claude-sonnet-5-6');
  assert.equal(config.reviewer.model, 'claude-opus-5-6');
  assert.equal(config.specialist.model, 'claude-sonnet-5-6');
  assert.equal(config.fixer.model, 'claude-sonnet-5-6');
  assert.equal(config.ciGraceMinutes, 10);
  assert.equal(config.ciRerun, false, 'off until the gateway offers a re-run (T-7109)');
  assert.equal(config.agentMarker, '🤖 dev-loop');
  assert.equal(config.maxFeedbackFixes, 3);
  assert.equal(config.sweepMinutes, 15);
  assert.deepEqual(config.ignoreAuthors, ['linear-code', 'github-actions', 'copilot', 'coderabbitai', 'dependabot', 'renovate', 'codecov', 'vercel', 'copilot-pull-request-reviewer', 'github-advanced-security', 'linear', 'sonarqubecloud', 'sonarcloud', 'snyk-bot', 'semgrep']);
  assert.notEqual(config.reviewer.model, config.builder.model);
  assert.notEqual(config.reviewer.model, config.fixer.model);
});

test('defaults rounds, CI grace and fixer, and leaves parallelism uncapped', () => {
  assert.equal(validateConfig({ builder, reviewer, maxParallel: null }).maxParallel, null);
  assert.equal(validateConfig({ builder, reviewer, maxParallel: 4 }).maxParallel, 4);
  assert.deepEqual(validateConfig({ builder, reviewer }), {
    builder,
    reviewer,
    specialist: reviewer,
    fixer: builder,
    maxRounds: 3,
    maxParallel: null,
    ciGraceMinutes: 10,
    ciPendingMinutes: 30,
    inFlightMinutes: 60,
    maxRedispatches: 2,
    ciRerun: false,
    maxFeedbackFixes: 3,
    sweepMinutes: 15,
    agentMarker: '🤖 dev-loop',
    ignoreAuthors: [],
  });
});

test('rejects a reviewer on the same model as the builder or the fixer, whatever the provider', () => {
  assert.throws(() => validateConfig({ builder, reviewer: builder }), /config\.builder/);
  assert.throws(() => validateConfig({ builder, reviewer: { provider: 'q', model: 'a' } }), /whatever the provider/);
  assert.throws(() => validateConfig({ builder, reviewer, fixer: { provider: 'other', model: 'b' } }), /config\.fixer/);
});

test('compares model families, not raw names: suffixes and aliases count as the same model', () => {
  assert.equal(modelFamily('claude-opus-5-6[1m]'), 'claude-opus');
  assert.equal(modelFamily('opus'), 'claude-opus');
  assert.equal(modelFamily('Claude-Sonnet-5-5'), 'claude-sonnet');
  assert.equal(modelFamily('gpt-5[high]'), 'gpt-5');
  for (const model of ['claude-opus-5-6[1m]', 'opus', 'claude-opus-4-1']) {
    assert.throws(() => validateConfig({ builder: { model: 'claude-opus-5-6' }, reviewer: { model } }), /different model/, model);
  }
  assert.throws(() => validateConfig({ builder: { model: 'fable' }, reviewer: { model: 'claude-sonnet-5-6' }, fixer: { model: 'sonnet[1m]' } }), /config\.fixer/);
  assert.doesNotThrow(() => validateConfig({ builder: { model: 'claude-opus-5-6' }, reviewer: { model: 'claude-fable-5-1' } }));
});

test('rejects bad numbers and missing models', () => {
  assert.throws(() => validateConfig({ builder, reviewer, maxRounds: 0 }), /maxRounds/);
  assert.throws(() => validateConfig({ builder, reviewer, maxParallel: 1.5 }), /maxParallel/);
  assert.throws(() => validateConfig({ builder, reviewer, maxParallel: 0 }), /maxParallel/);
  assert.throws(() => validateConfig({ builder, reviewer, ciGraceMinutes: -1 }), /ciGraceMinutes/);
  assert.throws(() => validateConfig({ builder, reviewer, ciPendingMinutes: 0 }), /ciPendingMinutes/);
  assert.throws(() => validateConfig({ builder, reviewer, inFlightMinutes: -1 }), /inFlightMinutes/);
  assert.throws(() => validateConfig({ builder, reviewer, maxRedispatches: 'x' }), /maxRedispatches/);
  assert.throws(() => validateConfig({ reviewer }), /builder/);
  assert.throws(() => loadConfig('/nonexistent/dev-loop.json'), /cannot read config/);
});

test('ciRerun is a boolean that defaults to off', () => {
  assert.equal(validateConfig({ builder, reviewer, ciRerun: true }).ciRerun, true);
  assert.equal(validateConfig({ builder, reviewer, ciRerun: false }).ciRerun, false);
  for (const bad of ['yes', 1]) assert.throws(() => validateConfig({ builder, reviewer, ciRerun: bad }), /ciRerun/);
});

test('maxRounds is the cap of fix passes: 1 to 3, there are only three review loops', () => {
  assert.equal(validateConfig({ builder, reviewer, maxRounds: 1 }).maxRounds, 1);
  assert.equal(validateConfig({ builder, reviewer, maxRounds: 3 }).maxRounds, 3);
  assert.equal(validateConfig({ builder, reviewer }).maxRounds, 3, 'three fix passes by default');
  assert.throws(() => validateConfig({ builder, reviewer, maxRounds: 4 }), /maxRounds must be at most 3/);
});

test('there is no floor on the first pass any more: minRounds is not a setting and changes nothing', () => {
  const config = validateConfig({ builder, reviewer, minRounds: 3 });
  assert.equal('minRounds' in config, false);
  assert.deepEqual(config, validateConfig({ builder, reviewer }));
});

test('the agent marker must be a non-empty string; the feedback cap a non-negative integer', () => {
  assert.equal(validateConfig({ builder, reviewer, agentMarker: '  🤖 x  ' }).agentMarker, '🤖 x');
  for (const agentMarker of ['', '  ', 3]) assert.throws(() => validateConfig({ builder, reviewer, agentMarker }), /agentMarker/);
  assert.equal(validateConfig({ builder, reviewer, maxFeedbackFixes: 0 }).maxFeedbackFixes, 0);
  for (const maxFeedbackFixes of [-1, 1.5, '3']) assert.throws(() => validateConfig({ builder, reviewer, maxFeedbackFixes }), /maxFeedbackFixes/);
});

test('ignoreAuthors is a list of non-empty strings, trimmed', () => {
  assert.deepEqual(validateConfig({ builder, reviewer, ignoreAuthors: [' a ', 'b'] }).ignoreAuthors, ['a', 'b']);
  for (const ignoreAuthors of ['a', [''], [1], [null]]) assert.throws(() => validateConfig({ builder, reviewer, ignoreAuthors }), /ignoreAuthors/);
});

test('sweepMinutes defaults to 15 and is a whole number of minutes from 1 to 60 (the watcher polls by the second, at least 60)', () => {
  assert.equal(validateConfig({ builder, reviewer }).sweepMinutes, 15);
  for (const sweepMinutes of [1, 7, 15, 45, 60]) assert.equal(validateConfig({ builder, reviewer, sweepMinutes }).sweepMinutes, sweepMinutes);
  for (const sweepMinutes of [0, -5, 61, 90, 7.5, '15']) {
    assert.throws(() => validateConfig({ builder, reviewer, sweepMinutes }), /sweepMinutes/);
  }
  assert.equal(validateConfig({ builder, reviewer, sweepMinutes: null }).sweepMinutes, 15, 'null falls back to the default, like the other optional keys');
});

test('the specialist reviewers default to the reviewer, and may share the builder model', () => {
  const base = { builder: { model: 'sonnet' }, reviewer: { model: 'opus' } };
  assert.equal(validateConfig(base).specialist.model, 'opus');
  assert.equal(validateConfig({ ...base, specialist: { model: 'sonnet' } }).specialist.model, 'sonnet');
  assert.throws(() => validateConfig({ ...base, specialist: {} }), /config\.specialist\.model/);
});
