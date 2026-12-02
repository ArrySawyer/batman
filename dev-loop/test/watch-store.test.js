import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { InputError } from '../lib/constants.js';
import { acquireLock, loadState, saveState } from '../lib/watch/store.js';
import { makeScrubber, oneLine } from '../lib/watch/text.js';

const root = mkdtempSync(join(tmpdir(), 'pr-watch-store-'));
let n = 0;
const fresh = () => join(root, `s${(n += 1)}`, 'state.json');
const PRS = { 'o/r#1': { head: 'abc' } };

test('a saved state loads back; the directory is private and the file 0600, with no temp file left', () => {
  const path = fresh();
  saveState(path, PRS);
  assert.deepEqual(loadState(path).prs, PRS);
  assert.equal(statSync(join(path, '..')).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(path, '..')), ['state.json']);
  saveState(path, { ...PRS, 'o/r#2': { head: 'def' } });
  assert.equal(Object.keys(loadState(path).prs).length, 2);
  assert.deepEqual(readdirSync(join(path, '..')), ['state.json']);
});

test('no state file is no baseline and says nothing', () => {
  const warnings = [];
  assert.equal(loadState(fresh(), (w) => warnings.push(w)), null);
  assert.deepEqual(warnings, []);
});

test('a zero-length state file (a crash before the flush) is no baseline, with a clear warning, not an error', () => {
  const path = fresh();
  saveState(path, PRS);
  writeFileSync(path, '');
  const warnings = [];
  assert.equal(loadState(path, (w) => warnings.push(w)), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^pr-watch: the state file .*state\.json is unusable \(it is empty\); starting from a fresh baseline/);
});

test('an unparsable or wrong-shaped state file is no baseline either', () => {
  const path = fresh();
  saveState(path, PRS);
  for (const text of ['{"version":2,"prs":', 'null', '{"version":2}', '{"version":99,"prs":{}}']) {
    writeFileSync(path, text);
    const warnings = [];
    assert.equal(loadState(path, (w) => warnings.push(w)), null, text);
    assert.equal(warnings.length, 1, text);
  }
});

test('a state path that cannot be read at all is an error', () => {
  const path = fresh();
  mkdirSync(path, { recursive: true });
  assert.throws(() => loadState(path), InputError);
});

test('a symlink planted at the old predictable temp name is not followed or written through', () => {
  const path = fresh();
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const victim = join(root, 'victim');
  writeFileSync(victim, 'precious');
  symlinkSync(victim, `${path}.${process.pid}.tmp`);
  saveState(path, PRS);
  assert.equal(readFileSync(victim, 'utf8'), 'precious');
  assert.deepEqual(loadState(path).prs, PRS);
});

test('a symlink at the state file path itself is replaced by the rename, never written through', () => {
  const path = fresh();
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const target = join(root, 'dangling-target');
  symlinkSync(target, path);
  saveState(path, PRS);
  assert.equal(existsSync(target), false, 'nothing was written through the link');
  assert.deepEqual(loadState(path).prs, PRS);
});

test('a state directory that others can write to is refused, and so is a file where the directory should be', () => {
  const path = fresh();
  const dir = join(path, '..');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o777);
  assert.throws(() => saveState(path, PRS), /writable by others.*chmod 700/);
  chmodSync(dir, 0o770);
  assert.throws(() => saveState(path, PRS), /writable by others/);
  chmodSync(dir, 0o755);
  saveState(path, PRS);
  chmodSync(dir, 0o700);
  saveState(path, PRS);
  const file = join(root, 'a-file');
  writeFileSync(file, '');
  assert.throws(() => saveState(join(file, 'state.json'), PRS), Error);
});

test('the lock: taken once, released, refused while its process is alive, taken over when it is not', () => {
  const path = fresh();
  const release = acquireLock(path);
  assert.equal(readFileSync(`${path}.lock`, 'utf8').trim(), String(process.pid));
  assert.throws(() => acquireLock(path), (err) => err instanceof InputError && err.message.includes(`pid ${process.pid}`) && err.message.includes('.lock'));
  release();
  assert.equal(existsSync(`${path}.lock`), false);
  release();
  acquireLock(path)();

  const { pid: dead } = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(`${path}.lock`, `${dead}\n`);
  acquireLock(path)();
  writeFileSync(`${path}.lock`, 'not a pid');
  acquireLock(path)();
  assert.equal(existsSync(`${path}.lock`), false);
});

test('oneLine collapses whitespace, strips control characters and ESC, and cuts by code point', () => {
  assert.equal(oneLine('a\n\n  b\tc\r\nd'), 'a b c d');
  assert.equal(oneLine('x\u001b[31mred\u001b[0m\u0007\u0000\u007f\u009by'), 'x[31mred[0my');
  assert.equal(oneLine(null), '');
  assert.equal(oneLine('abcdef', 4), 'abc…');
  assert.equal(oneLine('abcd', 4), 'abcd');
  const cut = oneLine('😀'.repeat(10), 4);
  assert.equal(cut, '😀😀😀…');
  assert.equal([...cut].length, 4);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(oneLine('😀'.repeat(300))), 'no split pair');
});

test('oneLine also drops bidirectional controls and zero-width characters', () => {
  const hidden = ['\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069', '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u2028', '\u2029', '\ufeff'];
  for (const ch of hidden) assert.equal(oneLine(`a${ch}b`), 'ab', `U+${ch.codePointAt(0).toString(16)}`);
  assert.equal(oneLine('admin\u202e gnp.exe\u200b'), 'admin gnp.exe');
  assert.equal(oneLine('x\u200d😀\u200dy'), 'x😀y', 'a joiner between emoji is dropped; the emoji stay');
});

test('the scrubber replaces a secret raw, JSON-escaped and URL-encoded, longest first', () => {
  const scrub = makeScrubber(['Bearer k"/&=', 'k"/&=', '', undefined]);
  assert.equal(scrub('a k"/&= b'), 'a [redacted] b');
  assert.equal(scrub('a Bearer k"/&= b'), 'a [redacted] b');
  assert.equal(scrub(`a ${JSON.stringify('k"/&=').slice(1, -1)} b`), 'a [redacted] b');
  assert.equal(scrub(`a ${encodeURIComponent('k"/&=')} b`), 'a [redacted] b');
  assert.equal(scrub(`a ${encodeURIComponent('Bearer k"/&=')} b`), 'a [redacted] b');
  assert.equal(makeScrubber([])('nothing to hide'), 'nothing to hide');
});

// Starters that all see the same stale lock at once: exactly one may win. Each child waits for a shared start time, then
// tries; a winner stays alive (a dead winner's lock would be stale, and rightly taken over) until every child has reported.
test('the lock takeover is safe: of several starters that find the same stale lock, exactly one wins', async () => {
  const storeUrl = new URL('../lib/watch/store.js', import.meta.url).href;
  const script = `
    import { acquireLock } from ${JSON.stringify(storeUrl)};
    const [state, at] = process.argv.slice(1);
    while (Date.now() < Number(at));
    try { acquireLock(state); console.log('WON'); setInterval(() => {}, 1000); }
    catch (err) { console.log('LOST ' + err.message); process.exit(0); }
  `;
  const { pid: dead } = spawnSync(process.execPath, ['-e', '']);
  for (let round = 0; round < 5; round += 1) {
    const path = fresh();
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.lock`, `${dead}\n`);
    const at = Date.now() + 600;
    const children = Array.from({ length: 8 }, () => spawn(process.execPath, ['--input-type=module', '-e', script, path, String(at)], { stdio: ['ignore', 'pipe', 'inherit'] }));
    const results = await Promise.all(children.map((child) => new Promise((resolve) => {
      let out = '';
      child.stdout.on('data', (d) => {
        out += d;
        if (out.includes('\n')) resolve(out.trim());
      });
      child.on('exit', () => resolve(out.trim()));
    })));
    for (const child of children) child.kill();
    assert.equal(results.filter((r) => r === 'WON').length, 1, `round ${round}: ${results.join(' | ')}`);
    assert.ok(results.filter((r) => r !== 'WON').every((r) => /^LOST another pr-watch( \(pid \d+\))? is (already using|taking over)/.test(r)), results.join(' | '));
    assert.deepEqual(readdirSync(join(path, '..')).filter((f) => f !== 'state.json.lock'), [], 'only the winner\'s lock is left');
  }
});

test('a takeover that finds another takeover in progress refuses, and says which file to delete if that one died', () => {
  const path = fresh();
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const { pid: dead } = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(`${path}.lock`, `${dead}\n`);
  writeFileSync(`${path}.lock.takeover`, `${process.pid}\n`);
  assert.throws(() => acquireLock(path), (err) => err instanceof InputError && /taking over/.test(err.message) && err.message.includes(`${path}.lock.takeover`));
  assert.equal(readFileSync(`${path}.lock`, 'utf8').trim(), String(dead), 'the stale lock was left alone');
});

test('a lock that turns out live once the takeover is held is not removed', () => {
  const path = fresh();
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const { pid: dead } = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(`${path}.lock`, `${dead}\n`);
  const first = acquireLock(path);
  assert.throws(() => acquireLock(path), /already using/);
  assert.equal(readFileSync(`${path}.lock`, 'utf8').trim(), String(process.pid));
  first();
});

test('taking over a stale lock leaves only the new lock behind', () => {
  const path = fresh();
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const { pid: dead } = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(`${path}.lock`, `${dead}\n`);
  const release = acquireLock(path);
  assert.equal(readFileSync(`${path}.lock`, 'utf8').trim(), String(process.pid));
  assert.deepEqual(readdirSync(join(path, '..')), ['state.json.lock']);
  release();
});
