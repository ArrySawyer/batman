// The local-files tracker: tickets and loop state in .scratch/<feature>/, read into snapshots and written back from a plan.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../lib/cli.js';
import { applyDecisions, parseTicket, readFeature, trackerSnapshots } from '../lib/local.js';
import { plan } from '../lib/plan.js';
import { parseRef } from '../lib/watch/settings.js';
import { H1, NOW, config } from './helpers.js';

function ticket({ title = '01: Thing', status = 'ready', blockedBy = 'none', repo = 'svc', branch, extra = '', body = '## What to build\n\nIt.\n' } = {}) {
  return `# ${title}\n\nStatus: ${status}\nBlocked by: ${blockedBy}\nRepo: ${repo}\nBranch: ${branch}\n${extra}\n${body}\n## Comments\n`;
}

// A feature with two PR tickets (02 is blocked by 01) and two build tickets under 01 (the second is blocked by the first).
function feature({ stateOf01 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-loop-local-'));
  const pr = (name, text, state) => {
    mkdirSync(join(dir, 'prs', name, 'builds'), { recursive: true });
    writeFileSync(join(dir, 'prs', name, 'pr.md'), text);
    if (state) writeFileSync(join(dir, 'prs', name, 'state.json'), JSON.stringify(state));
  };
  pr('01-queue', ticket({ title: '01: Queue', branch: 'feat/01-queue' }), stateOf01);
  pr('02-api', ticket({ title: '02: API', status: 'draft', blockedBy: '01', branch: 'feat/02-api' }));
  writeFileSync(join(dir, 'prs', '01-queue', 'builds', '01-schema.md'), ticket({ title: '01: Schema', status: 'draft', branch: 'feat/01-queue-b01' }));
  writeFileSync(join(dir, 'prs', '01-queue', 'builds', '02-worker.md'), ticket({ title: '02: Worker', status: 'draft', blockedBy: '01', branch: 'feat/01-queue-b02' }));
  return dir;
}

const read = (dir, ...parts) => readFileSync(join(dir, ...parts), 'utf8');

describe('parseTicket', () => {
  test('reads the header lines of a ticket file and keeps the text', () => {
    const t = parseTicket(ticket({ title: '02: Retry', status: 'in-review-loop-2', blockedBy: '01, 03', branch: 'f/02' }), 'x.md');
    assert.deepEqual([t.title, t.status, t.blockedBy, t.repo, t.branch], ['02: Retry', 'in-review-loop-2', [1, 3], 'svc', 'f/02']);
    assert.match(t.text, /## What to build/);
  });

  test('keeps every header line in `fields` and ignores the ones it does not know (a mirror adds its own)', () => {
    const t = parseTicket(ticket({ branch: 'f/01' }).replace('\n\n## What', '\nMOSCOW: COULD\nElsewhere: T-7 https://x/7\n\n## What'), 'x.md');
    assert.deepEqual([t.fields.moscow, t.fields.elsewhere, t.branch], ['COULD', 'T-7 https://x/7', 'f/01']);
    assert.equal(trackerSnapshots(feature()).length, 2);
  });

  test('none means no blockers; a missing Branch is null and a build ticket needs no Repo', () => {
    assert.deepEqual(parseTicket('# 01: T\n\nStatus: ready\nBlocked by: none\n', 'x').blockedBy, []);
    const bare = parseTicket('# 01: T\n\nStatus: ready\nBlocked by: none\n\n## Body\n', 'x');
    assert.deepEqual([bare.blockedBy, bare.branch, bare.repo], [[], null, null]);
  });

  test('a PR ticket needs Blocked by and Repo, a build ticket Blocked by; the error names the file and the header rule', () => {
    assert.throws(() => parseTicket('# 1: T\n\nStatus: ready\nRepo: svc\n', 'pr.md', 'pr'), /pr\.md: no Blocked by: line \(header lines must come before the first heading or prose line/);
    assert.throws(() => parseTicket('# 1: T\n\nStatus: ready\nBlocked by: none\n', 'pr.md', 'pr'), /pr\.md: no Repo: line/);
    assert.throws(() => parseTicket('# 1: T\n\nStatus: draft\n', 'b.md', 'build'), /b\.md: no Blocked by: line/);
    assert.equal(parseTicket('# 1: T\n\nStatus: ready\nBlocked by: none\nRepo: svc\n', 'pr.md', 'pr').repo, 'svc');
  });

  test('a header line below prose is not silently ignored', () => {
    const text = '# 1: T\n\nStatus: ready\nBlocked by: none\n\nSome words.\nRepo: svc\n';
    assert.throws(() => parseTicket(text, 'pr.md', 'pr'), /pr\.md: no Repo: line \(header lines must come before/);
  });

  test('refuses a file with no title, no status, an unknown status or a bad blocker', () => {
    assert.throws(() => parseTicket('Status: ready\n', 'a.md'), /a\.md: the first line must be/);
    assert.throws(() => parseTicket('# 1: T\n\n## Body\n', 'a.md'), /a\.md: no Status: line/);
    assert.throws(() => parseTicket('# 1: T\n\nStatus: Ready for work\n', 'a.md'), /Status "Ready for work" is not one of/);
    assert.throws(() => parseTicket('# 1: T\n\nStatus: ready\nBlocked by: T-5\n', 'a.md'), /use ticket numbers or none/);
  });
});

describe('Waits for', () => {
  const waitsFor = (value, status = 'draft', kind = 'pr') => parseTicket(ticket({ status, branch: 'f/02', extra: `Waits for: ${value}\n` }), 'pr.md', kind).waitsFor;

  test('reads owner/repo#N, with the value as written', () => {
    assert.deepEqual(waitsFor('acme/some-repo.js#128'), { value: 'acme/some-repo.js#128', pr: 'acme/some-repo.js#128' });
  });

  test('reads a plain pull request URL and keeps it as written, with pr in the owner/repo#N form', () => {
    const value = 'https://github.com/acme/some-repo.js/pull/128';
    assert.deepEqual(waitsFor(value), { value, pr: 'acme/some-repo.js#128' });
  });

  test('owner and repo are lower-cased, so the short and URL forms of one PR give the same pr', () => {
    assert.equal(waitsFor('Acme/Lib#12').pr, 'acme/lib#12');
    assert.equal(waitsFor('https://github.com/Acme/Lib/pull/12').pr, 'acme/lib#12');
    assert.equal(waitsFor('Acme/Lib#12').value, 'Acme/Lib#12');
  });

  test('a repo name ending in .git is malformed', () => {
    for (const value of ['acme/lib.git#12', 'acme/Lib.GIT#12', 'https://github.com/acme/lib.git/pull/12']) {
      assert.deepEqual(waitsFor(value), { value, pr: null }, value);
    }
    assert.equal(waitsFor('acme/lib.github#12').pr, 'acme/lib.github#12');
  });

  test('the number is normalised to the watcher\'s key, and 0 is malformed', () => {
    assert.equal(waitsFor('acme/lib#012').pr, 'acme/lib#12');
    assert.equal(waitsFor('https://github.com/acme/lib/pull/012').pr, 'acme/lib#12');
    assert.equal(waitsFor('acme/lib#012').value, 'acme/lib#012');
    for (const value of ['acme/lib#0', 'acme/lib#000', 'https://github.com/acme/lib/pull/0']) {
      assert.deepEqual(waitsFor(value), { value, pr: null }, value);
    }
  });

  test('an owner the watcher rejects is malformed, and every ref read is one the watcher accepts', () => {
    for (const value of ['../lib#1', './lib#1', '../lib/pull/1', 'https://github.com/../lib/pull/1', 'https://github.com/./lib/pull/1']) {
      assert.deepEqual(waitsFor(value), { value, pr: null }, value);
    }
    for (const value of ['acme/lib#12', 'Acme/Lib#12', 'https://github.com/Acme/Some-Repo.js/pull/128', 'a.b/c_d#1', 'acme/lib#012']) {
      assert.equal(parseRef(waitsFor(value).pr).key, waitsFor(value).pr, value);
    }
  });

  test('a missing line is null, and a ticket without it parses as before', () => {
    assert.equal(parseTicket(ticket({ branch: 'f/02' }), 'pr.md', 'pr').waitsFor, null);
    assert.equal(parseTicket(ticket({ branch: 'f/02', extra: 'Waits for:\n' }), 'pr.md', 'pr').waitsFor, null);
  });

  test('a malformed value keeps what was written and has no PR', () => {
    for (const value of ['12', '#12', 'acme/lib', 'acme/lib#', 'acme/lib#12x', 'acme/lib#12 and acme/lib#13', 'acme#12']) {
      assert.deepEqual(waitsFor(value), { value, pr: null }, value);
    }
  });

  test('a URL that is not exactly a pull request URL is malformed', () => {
    for (const value of [
      'https://github.com/acme/lib/issues/12',
      'https://github.com/acme/lib/pull/12/files',
      'https://github.com/acme/lib/pull/12/',
      'https://github.com/acme/lib/pull/12#issuecomment-1',
      'https://github.com/acme/lib/pull/12?diff=split',
      'https://github.com/acme/lib/pull/',
      'https://github.com/acme/lib',
      'http://github.com/acme/lib/pull/12',
      'https://example.com/acme/lib/pull/12',
    ]) {
      assert.deepEqual(waitsFor(value), { value, pr: null }, value);
    }
  });

  test('a build ticket ignores the line', () => {
    assert.equal(waitsFor('acme/lib#12', 'draft', 'build'), null);
  });

  test('the snapshot carries it only while the ticket is draft (the dispatcher reads the PR state for that one)', () => {
    const dir = feature();
    writeFileSync(join(dir, 'prs', '02-api', 'pr.md'), ticket({ title: '02: API', status: 'draft', blockedBy: '01', branch: 'feat/02-api', extra: 'Waits for: acme/lib#12\n' }));
    const [one, two] = trackerSnapshots(dir);
    assert.deepEqual(two.waitsFor, { value: 'acme/lib#12', pr: 'acme/lib#12' });
    assert.equal(one.waitsFor, null);
    for (const status of ['ready', 'building', 'needs-human', 'done']) {
      writeFileSync(join(dir, 'prs', '02-api', 'pr.md'), ticket({ title: '02: API', status, blockedBy: '01', branch: 'feat/02-api', extra: 'Waits for: acme/lib#12\n' }));
      assert.equal(trackerSnapshots(dir)[1].waitsFor, null, status);
    }
  });

  test('the snapshot carries the URL form with pr normalised', () => {
    const dir = feature();
    writeFileSync(join(dir, 'prs', '02-api', 'pr.md'), ticket({ title: '02: API', status: 'draft', blockedBy: '01', branch: 'feat/02-api', extra: 'Waits for: https://github.com/acme/lib/pull/12\n' }));
    assert.deepEqual(trackerSnapshots(dir)[1].waitsFor, { value: 'https://github.com/acme/lib/pull/12', pr: 'acme/lib#12' });
  });

  test('through the engine: the dispatcher adds the PR state; merged promotes the draft ticket and the file says ready', () => {
    const dir = feature();
    writeFileSync(join(dir, 'prs', '02-api', 'pr.md'), ticket({ title: '02: API', status: 'draft', blockedBy: 'none', branch: 'feat/02-api', extra: 'Waits for: acme/lib#12\n' }));
    const [one, two] = trackerSnapshots(dir);
    const tickets = (prState) => [one, { ...two, waitsFor: { ...two.waitsFor, state: prState } }].map((t) => ({ ...t, defaultBranch: 'main' }));
    const open = plan({ now: NOW, tickets: tickets('open') }, config);
    assert.deepEqual(open.watch, ['02-api']);
    assert.deepEqual(applyDecisions(dir, open).map((c) => c.ticket), ['01-queue', '01-queue/01-schema', '01-queue'], 'nothing is written for the waiting ticket');
    const merged = plan({ now: NOW, tickets: tickets('merged') }, config);
    applyDecisions(dir, merged);
    assert.match(read(dir, 'prs', '02-api', 'pr.md'), /^Status: ready$/m);
  });
});

describe('trackerSnapshots', () => {
  test('reads each PR ticket with its blockers and build tickets, in number order', () => {
    const [one, two] = trackerSnapshots(feature()).map((s) => s);
    assert.equal(one.ticket.id, '01-queue');
    assert.deepEqual([one.ticket.status, one.ticket.branch, one.repo, one.ticket.state], ['ready', 'feat/01-queue', 'svc', null]);
    assert.deepEqual(one.blockers, []);
    assert.deepEqual(one.buildTickets.map((b) => [b.id, b.status, b.branch, b.blockedBy]), [
      ['01-queue/01-schema', 'draft', 'feat/01-queue-b01', []],
      ['01-queue/02-worker', 'draft', 'feat/01-queue-b02', ['01-queue/01-schema']],
    ]);
    assert.match(one.buildTickets[0].text, /^# 01: Schema/);
    assert.deepEqual(two.blockers, [{ id: '01-queue', status: 'ready', repo: 'svc', branch: 'feat/01-queue', handedOff: false }]);
  });

  test('state.json comes back as the ticket state and each build ticket gets its own entry; a handed-off blocker says so', () => {
    const dir = feature({ stateOf01: { schemaVersion: 1, cycle: 1, round: 2, end: 'handoff', builds: { '01-schema': { schemaVersion: 1, redo: 0, built: H1 } } } });
    writeFileSync(join(dir, 'prs', '01-queue', 'pr.md'), ticket({ title: '01: Queue', status: 'needs-human', branch: 'feat/01-queue' }));
    const [one, two] = trackerSnapshots(dir);
    assert.deepEqual(one.ticket.state, { schemaVersion: 1, cycle: 1, round: 2, end: 'handoff' });
    assert.deepEqual(one.buildTickets.map((b) => b.state), [{ schemaVersion: 1, redo: 0, built: H1 }, null]);
    assert.equal(two.blockers[0].handedOff, true);
  });

  test('a state.json with builds only is no loop state yet', () => {
    const [one] = trackerSnapshots(feature({ stateOf01: { schemaVersion: 1, builds: { '01-schema': { redo: 1 } } } }));
    assert.equal(one.ticket.state, null);
    assert.deepEqual(one.buildTickets[0].state, { redo: 1 });
  });

  test('refuses a bad feature folder, bad JSON, a missing blocker and duplicate numbers', () => {
    assert.throws(() => trackerSnapshots(mkdtempSync(join(tmpdir(), 'dev-loop-empty-'))), /not a feature folder/);
    const badJson = feature();
    writeFileSync(join(badJson, 'prs', '01-queue', 'state.json'), '{ nope');
    assert.throws(() => trackerSnapshots(badJson), /state\.json is not valid JSON/);
    const newer = feature({ stateOf01: { schemaVersion: 2, cycle: 1 } });
    assert.throws(() => trackerSnapshots(newer), /schemaVersion 2 is newer than this dev-loop understands/);
    assert.throws(() => applyDecisions(newer, [{ kind: 'pr', ticket: '01-queue', setStatus: 'done' }]), /schemaVersion 2 is newer/);
    const missing = feature();
    writeFileSync(join(missing, 'prs', '02-api', 'pr.md'), ticket({ title: '02: API', blockedBy: '07', branch: 'b' }));
    assert.throws(() => trackerSnapshots(missing), /blocked by ticket 7, which does not exist/);
    const dup = feature();
    mkdirSync(join(dup, 'prs', '01-other'));
    writeFileSync(join(dup, 'prs', '01-other', 'pr.md'), ticket({ branch: 'b' }));
    assert.throws(() => readFeature(dup), /two PR tickets are numbered 1/);
  });
});

describe('the engine on local snapshots', () => {
  const live = (s, extra = {}) => ({ ...s, defaultBranch: 'main', now: NOW, worktree: undefined, ...extra });

  test('a ready PR ticket with build tickets starts its first build ticket; the second waits; the draft PR ticket is skipped', () => {
    const [one, two] = trackerSnapshots(feature());
    const result = plan({ now: NOW, tickets: [live(one), live(two)] }, config);
    const [a, b] = result.decisions;
    assert.deepEqual([a.action, a.setStatus], ['wait', 'building']);
    assert.deepEqual(a.builds.map((x) => [x.ticket, x.action, x.setStatus]), [
      ['01-queue/01-schema', 'build', 'building'],
      ['01-queue/02-worker', 'wait', null],
    ]);
    assert.equal(a.builds[0].branch, 'feat/01-queue-b01');
    assert.equal(a.builds[0].prBranch, 'feat/01-queue');
    assert.deepEqual([b.action, b.reason], ['skip', 'draft; waiting for a person to set ready']);
    assert.deepEqual(result.dispatch, ['01-queue/01-schema']);
  });
});

describe('applyDecisions', () => {
  function plan1(dir, extra = {}) {
    const [one, two] = trackerSnapshots(dir);
    return plan({ now: NOW, tickets: [{ ...one, defaultBranch: 'main', ...extra }, { ...two, defaultBranch: 'main' }] }, config);
  }

  test('writes the new statuses and a state.json with the PR state and one entry per build ticket', () => {
    const dir = feature();
    const changes = applyDecisions(dir, plan1(dir));
    assert.deepEqual(changes.map((c) => [c.ticket, c.status ?? 'state']), [['01-queue', 'building'], ['01-queue/01-schema', 'building'], ['01-queue', 'state']]);
    assert.match(read(dir, 'prs', '01-queue', 'pr.md'), /^Status: building$/m);
    assert.match(read(dir, 'prs', '01-queue', 'builds', '01-schema.md'), /^Status: building$/m);
    assert.match(read(dir, 'prs', '01-queue', 'builds', '02-worker.md'), /^Status: draft$/m);
    assert.match(read(dir, 'prs', '02-api', 'pr.md'), /^Status: draft$/m);
    const state = JSON.parse(read(dir, 'prs', '01-queue', 'state.json'));
    assert.equal(state.schemaVersion, 1);
    assert.deepEqual([state.cycle, state.round], [1, 0]);
    assert.deepEqual(Object.keys(state.builds), ['01-schema']);
    assert.equal(state.builds['01-schema'].schemaVersion, 1);
    assert.equal(state.builds['01-schema'].redo, 0);
    assert.equal(readdirSync(join(dir, 'prs', '01-queue')).some((f) => f.includes('.tmp-')), false, 'no temporary file is left');
  });

  test('keeps the rest of the ticket file and the other build entries; comments and body are untouched', () => {
    const dir = feature({ stateOf01: { schemaVersion: 1, cycle: 1, round: 0, builds: { '02-worker': { schemaVersion: 1, redo: 1 } } } });
    const before = read(dir, 'prs', '01-queue', 'builds', '01-schema.md');
    applyDecisions(dir, plan1(dir));
    const after = read(dir, 'prs', '01-queue', 'builds', '01-schema.md');
    assert.equal(after, before.replace('Status: draft', 'Status: building'));
    assert.deepEqual(Object.keys(JSON.parse(read(dir, 'prs', '01-queue', 'state.json')).builds).sort(), ['01-schema', '02-worker']);
  });

  test('a second tick from the written files carries on: the first build ticket is in flight, nothing is written for a wait', () => {
    const dir = feature();
    applyDecisions(dir, plan1(dir));
    const second = plan1(dir, { inFlight: true });
    assert.equal(second.decisions[0].inFlight, true);
    assert.deepEqual(applyDecisions(dir, second), []);
  });

  test('a merged PR marks the ticket done on disk', () => {
    const dir = feature({ stateOf01: { schemaVersion: 1, cycle: 1, round: 1, end: 'handoff' } });
    writeFileSync(join(dir, 'prs', '01-queue', 'pr.md'), ticket({ title: '01: Queue', status: 'needs-human', branch: 'feat/01-queue' }));
    const result = plan1(dir, { pr: { number: 7, state: 'merged', head: H1, base: 'main', branch: 'feat/01-queue' } });
    assert.equal(result.decisions[0].setStatus, 'done');
    applyDecisions(dir, result);
    assert.match(read(dir, 'prs', '01-queue', 'pr.md'), /^Status: done$/m);
    assert.deepEqual(JSON.parse(read(dir, 'prs', '01-queue', 'state.json')), { schemaVersion: 1, cycle: 1, round: 1, end: 'handoff' }, 'the state file is left alone');
  });

  test('always writes schemaVersion into state.json, even when the plan state has none', () => {
    const dir = feature();
    applyDecisions(dir, [{ kind: 'pr', ticket: '01-queue', state: { cycle: 1, round: 3 } }]);
    assert.deepEqual(JSON.parse(read(dir, 'prs', '01-queue', 'state.json')), { schemaVersion: 1, cycle: 1, round: 3 });
  });

  test('is all or nothing: a bad status or ticket changes no file, and the error names the ticket', () => {
    const dir = feature();
    const files = ['pr.md', 'builds/01-schema.md'].map((f) => join('prs', '01-queue', f));
    const before = files.map((f) => read(dir, f));
    const ok = { kind: 'pr', ticket: '01-queue', setStatus: 'building', builds: [{ ticket: '01-queue/01-schema', setStatus: 'building' }], state: { cycle: 1 } };
    assert.throws(() => applyDecisions(dir, [ok, { kind: 'pr', ticket: '02-api', setStatus: 'bogus' }]), /cannot set status "bogus" on 02-api/);
    assert.throws(() => applyDecisions(dir, [ok, { kind: 'pr', ticket: '02-api', builds: [{ ticket: '02-api/09-none', setStatus: 'built' }] }]), /02-api\/09-none: no such build ticket/);
    assert.throws(() => applyDecisions(dir, [{ ...ok, builds: [{ ticket: '01-queue/01-schema', setStatus: 'bogus' }] }]), /cannot set status "bogus" on 01-queue\/01-schema/);
    assert.deepEqual(files.map((f) => read(dir, f)), before);
    assert.equal(existsSync(join(dir, 'prs', '01-queue', 'state.json')), false);
  });

  test('refuses a decision for a ticket that is not in the folder', () => {
    const dir = feature();
    assert.throws(() => applyDecisions(dir, [{ kind: 'pr', ticket: '09-none', setStatus: 'done' }]), /no such PR ticket/);
    assert.throws(() => applyDecisions(dir, [{ kind: 'pr', ticket: '01-queue', builds: [{ ticket: '01-queue/09-none', setStatus: 'built' }] }]), /no such build ticket/);
    assert.throws(() => applyDecisions(dir, [{ kind: 'pr', ticket: '01-queue', setStatus: 'in progress' }]), /cannot set status "in progress" on 01-queue/);
  });
});

describe('the local commands of the CLI', () => {
  const call = (argv, stdin = '') => {
    let out = '';
    let err = '';
    const code = run(argv, { stdin: () => stdin, stdout: (t) => (out += t), stderr: (t) => (err += t), env: {} });
    return { code, out, err };
  };

  test('local snapshot prints the tickets, and local apply writes a plan back', () => {
    const dir = feature();
    const snap = call(['local', 'snapshot', dir]);
    assert.equal(snap.code, 0);
    const { tickets } = JSON.parse(snap.out);
    assert.deepEqual(tickets.map((t) => t.ticket.id), ['01-queue', '02-api']);
    const planned = plan({ now: NOW, tickets: tickets.map((t) => ({ ...t, defaultBranch: 'main' })) }, config);
    const applied = call(['local', 'apply', dir], JSON.stringify(planned));
    assert.equal(applied.code, 0);
    assert.equal(JSON.parse(applied.out).changes.length, 3);
    assert.match(read(dir, 'prs', '01-queue', 'pr.md'), /^Status: building$/m);
  });

  test('local needs a folder and a known subcommand; a bad folder exits 2', () => {
    const usage = /local needs snapshot <feature-dir> or apply <feature-dir> <plan\.json>/;
    for (const argv of [['local'], ['local', 'nope', '/tmp'], ['local', 'nope']]) {
      const r = call(argv);
      assert.equal(r.code, 2);
      assert.match(r.err, usage);
    }
    assert.equal(call(['local', 'snapshot']).code, 2);
    assert.equal(call(['local', 'snapshot', '/nonexistent/feature']).code, 2);
  });
});
