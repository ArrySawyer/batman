import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict } from '../lib/verdict.js';
import { FAIL_TEXT, PASS_TEXT } from './helpers.js';

test('parses a PASS verdict with nits', () => {
  assert.deepEqual(parseVerdict(PASS_TEXT), {
    verdict: 'PASS',
    blocking: [],
    nits: [{ id: 'STD-2', text: 'rename x' }],
  });
});

test('parses a FAIL verdict with blocking findings', () => {
  assert.deepEqual(parseVerdict(FAIL_TEXT), {
    verdict: 'FAIL',
    blocking: [{ id: 'SPEC-1', text: 'missing validation' }],
    nits: [],
  });
});

test('accepts markdown emphasis and headings around the verdict and lists', () => {
  const text = '**VERDICT: FAIL**\n\n### Blocking:\n- [STD-1] bug in `x`\n  continues here\n\n### Nits\n* [STD-3] typo\n';
  const review = parseVerdict(text);
  assert.equal(review.verdict, 'FAIL');
  assert.deepEqual(review.blocking, [{ id: 'STD-1', text: 'bug in `x` continues here' }]);
  assert.deepEqual(review.nits, [{ id: 'STD-3', text: 'typo' }]);
});

test('more than one VERDICT line is INVALID', () => {
  for (const text of [
    `VERDICT: PASS\nBlocking:\n- None\nNits:\n- None\n\n${FAIL_TEXT}`,
    `## Standards\nVERDICT: FAIL\n\n${PASS_TEXT}`,
    `${FAIL_TEXT}\nVERDICT: PASS`,
  ]) {
    const review = parseVerdict(text);
    assert.equal(review.verdict, 'INVALID', text);
    assert.match(review.error, /exactly one/);
  }
});

test('empty or missing verdict is INVALID, never PASS', () => {
  for (const text of ['', '   ', 'Looks good to me!', undefined, null]) {
    assert.equal(parseVerdict(text).verdict, 'INVALID');
  }
});

test('missing lists are INVALID', () => {
  assert.equal(parseVerdict('VERDICT: PASS\nNits:\n- None').verdict, 'INVALID');
  assert.equal(parseVerdict('VERDICT: PASS\nBlocking:\n- None').verdict, 'INVALID');
});

test('PASS with blocking findings is INVALID', () => {
  const review = parseVerdict('VERDICT: PASS\nBlocking:\n- [STD-1] bug\nNits:\n- None');
  assert.equal(review.verdict, 'INVALID');
  assert.match(review.error, /PASS with blocking/);
});

test('FAIL with no blocking findings is INVALID', () => {
  assert.equal(parseVerdict('VERDICT: FAIL\nBlocking:\n- None\nNits:\n- [STD-1] x').verdict, 'INVALID');
});

test('findings need a stable ID', () => {
  const review = parseVerdict('VERDICT: FAIL\nBlocking:\n- a bug without an id\nNits:\n- None');
  assert.equal(review.verdict, 'INVALID');
  assert.match(review.error, /without an \[ID\]/);
});

test('duplicate finding IDs are INVALID', () => {
  const review = parseVerdict('VERDICT: FAIL\nBlocking:\n- [STD-1] a\nNits:\n- [STD-1] b');
  assert.equal(review.verdict, 'INVALID');
});

test('numbered lists are INVALID', () => {
  const review = parseVerdict('VERDICT: FAIL\nBlocking:\n1. [SPEC-1] bug\nNits:\n- None');
  assert.equal(review.verdict, 'INVALID');
  assert.match(review.error, /unexpected line/);
});

test('prose under a list is INVALID', () => {
  for (const text of [
    'VERDICT: FAIL\nBlocking:\nThe following blocks:\n- [SPEC-1] bug\nNits:\n- None',
    'VERDICT: FAIL\nBlocking:\n- [SPEC-1] bug\nalso this is bad\nNits:\n- None',
    'VERDICT: PASS\nsome words\nBlocking:\n- None\nNits:\n- None',
  ]) {
    assert.equal(parseVerdict(text).verdict, 'INVALID', text);
  }
});

test('anything after the Nits list is INVALID', () => {
  for (const tail of ['## Extra\n- [SPEC-9] hidden blocker', '- [SPEC-9] hidden blocker', 'Thanks!', 'Blocking:\n- [SPEC-9] again']) {
    const review = parseVerdict(`VERDICT: PASS\n\nBlocking:\n- None\n\nNits:\n- [STD-1] x\n\n${tail}`);
    assert.equal(review.verdict, 'INVALID', tail);
  }
});

test('None mixed with findings is INVALID', () => {
  assert.equal(parseVerdict('VERDICT: FAIL\nBlocking:\n- None\n- [SPEC-1] bug\nNits:\n- None').verdict, 'INVALID');
  assert.equal(parseVerdict('VERDICT: FAIL\nBlocking:\n- [SPEC-1] bug\n- None\nNits:\n- None').verdict, 'INVALID');
});

test('a fenced verdict block and a blank line after a heading are accepted', () => {
  const review = parseVerdict('```text\nVERDICT: FAIL\n\nBlocking:\n\n- [SPEC-1] bug\n\nNits:\n- None\n```\n');
  assert.equal(review.verdict, 'FAIL');
  assert.deepEqual(review.blocking, [{ id: 'SPEC-1', text: 'bug' }]);
});

test('an empty Blocking list is INVALID; it must say "- None"', () => {
  for (const text of [
    'VERDICT: PASS\nBlocking:\nNits:\n- None',
    'VERDICT: PASS\n\nBlocking:\n\nNits:\n- [STD-1] x\n',
    'VERDICT: PASS\nNits:\n- None\nBlocking:\n',
    'VERDICT: PASS\nNits:\n- None\nBlocking:',
  ]) {
    const review = parseVerdict(text);
    assert.equal(review.verdict, 'INVALID', text);
    assert.match(review.error, /empty Blocking list/, text);
  }
});

test('accepts BP-n finding IDs alongside STD and SPEC', () => {
  const review = parseVerdict('VERDICT: FAIL\nBlocking:\n- [SPEC-1] bug\nNits:\n- [STD-2] rename x\n- [BP-1] use the documented API (https://example.com/docs)');
  assert.equal(review.verdict, 'FAIL');
  assert.deepEqual(review.nits.map((n) => n.id), ['STD-2', 'BP-1']);
});
