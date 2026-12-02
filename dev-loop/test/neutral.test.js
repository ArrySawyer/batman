// The engine and its tests carry no tracker's strings: the statuses are the local status words, and the people-facing
// wording (who "a person" is, which tracker holds the tickets) lives in the overlay docs, not here.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_LOOPS, STATUS, STATUSES, isClosed, loopStatus } from '../lib/constants.js';
import { plan } from '../lib/plan.js';
import { FAIL_TEXT, HANDED, PASS_CLEAN, config, green, pr, review, snap } from './helpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const libDir = join(here, '..', 'lib');
const hero = [
  '(?<![A-Za-z])Harry',
  'Linear',
  'Needs Harry',
  'Ready for agent',
  'Agent (?:label|building|built|loop|reviewing|fixing|notes)',
  'In Progress',
  'statusType',
  'CORE-\\d',
].join('|');

const code = (path) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');

describe('the status words', () => {
  test('are the status vocabulary of the local-files tracker, in the order a ticket moves through them', () => {
    assert.deepEqual(STATUSES, ['draft', 'ready', 'building', 'built', 'in-review-loop-1', 'in-review-loop-2', 'in-review-loop-3', 'needs-human', 'done', 'closed']);
    assert.equal(STATUS.NEEDS_HUMAN, 'needs-human');
    assert.equal(MAX_LOOPS, 3);
    assert.equal(loopStatus('review', 0), 'in-review-loop-1');
  });

  test('done and closed leave the loop, nothing else does', () => {
    for (const status of STATUSES) assert.equal(isClosed({ status }), status === 'done' || status === 'closed', status);
    assert.equal(isClosed(null), false);
    assert.equal(isClosed({}), false);
  });
});

describe('no tracker strings in the engine or its tests', () => {
  const libFiles = readdirSync(libDir).filter((f) => f.endsWith('.js')).map((f) => join(libDir, f));
  const testFiles = readdirSync(here).filter((f) => f.endsWith('.js') && !/^(neutral|feedback|watch-)/.test(f) && f !== 'fake-gateway.js').map((f) => join(here, f));

  for (const file of [...libFiles, ...testFiles]) {
    test(file.slice(file.indexOf('dev-loop/') + 9), () => {
      const match = new RegExp(hero).exec(code(file));
      assert.equal(match, null, match ? `found "${match[0]}"` : '');
    });
  }
});

describe('what the engine says when it has a person to wait on', () => {
  const texts = (s) => JSON.stringify(plan([s], config));

  test('decisions and reasons say "a person" and use the status words, and nothing else', () => {
    const scenes = [
      snap({ ticket: { status: 'draft' } }),
      snap({ ticket: { status: 'needs-human' } }),
      snap({ ticket: { status: 'ready', branch: null } }),
      snap({ ticket: { status: 'needs-human', state: HANDED }, pr: pr({ draft: false }), answer: { text: '', override: 'skip' } }),
      snap({ ticket: { status: 'in-review-loop-1' }, pr: pr(), review: review(PASS_CLEAN), completed: 'review', ci: green() }),
      snap({ ticket: { status: 'in-review-loop-1' }, state: { cycle: 1, round: 3 }, pr: pr(), review: review(FAIL_TEXT), completed: 'review' }),
      snap({ ticket: { status: 'ready' }, blockers: [{ id: 'B-0', status: 'needs-human', prState: 'closed' }] }),
      snap({ ticket: { status: 'ready' }, buildTickets: [{ id: 'B-1', status: 'needs-human', state: { redo: 0, asked: 'q' }, branch: 'b' }] }),
      snap({ ticket: { status: 'ready' }, buildTickets: [{ id: 'B-1', branch: null, status: 'draft' }] }),
    ];
    for (const s of scenes) {
      const text = texts(s);
      assert.equal(new RegExp(hero).exec(text), null, text);
    }
  });

  test('the person is named once, the same way, in every reason', () => {
    const d = plan([snap({ ticket: { status: 'needs-human', state: { cycle: 1, round: 0, end: 'skip' } } })], config).decisions[0];
    assert.equal(d.reason, 'a person dropped it from the loop');
    const handoff = plan([snap({ ticket: { status: 'in-review-loop-1' }, pr: pr(), review: review(PASS_CLEAN), completed: 'review', ci: green() })], config).decisions[0];
    assert.equal(handoff.state.reason, 'ready to merge, review passed, CI green');
  });
});
