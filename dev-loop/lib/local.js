// The local-files tracker (see issue-tracker-local.md in the setup-agent-workflow skill): reads a feature's tickets
// and loop state into the tracker half of the dispatcher's snapshots, and writes a plan's decisions back. Only the
// dispatcher calls this; builders never see `.scratch/`.
//
//   <feature>/prs/<NN>-<slug>/pr.md                  PR ticket (id: its directory name)
//   <feature>/prs/<NN>-<slug>/state.json             loop state (own fields, plus `builds`: one entry per build ticket)
//   <feature>/prs/<NN>-<slug>/builds/<NN>-<slug>.md  build tickets (id: `<PR id>/<file name without .md>`)
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InputError, STATUS, STATUSES } from './constants.js';
import { SCHEMA_VERSION, fieldsOf } from './state.js';
import { parsePrRef } from './util.js';

export const FIELD = /^([A-Za-z][A-Za-z ]*?):[ \t]*(.*)$/;

// The title line and the `Key: value` lines of a ticket file's header (up to the first heading or paragraph). Keys are
// lowercased. Extra lines a project's mirror adds (see tracker-operations.md) land in `fields` and are ignored here.
export function parseHeader(text, where) {
  const lines = String(text).split('\n');
  const fields = {};
  let i = lines.findIndex((line) => line.trim() !== '');
  const title = i >= 0 && lines[i].startsWith('# ') ? lines[i].slice(2).trim() : null;
  if (title === null) throw new InputError(`${where}: the first line must be a "# <number>: <title>" heading`);
  for (i += 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    const match = FIELD.exec(lines[i]);
    if (!match || lines[i].startsWith('#')) break;
    fields[match[1].trim().toLowerCase()] = match[2].trim();
  }
  return { title, fields };
}

// The header lines each ticket kind needs. `Branch:` stays optional: a project's mirror may write it after the file exists.
const REQUIRED = { pr: ['Blocked by', 'Repo'], build: ['Blocked by'] };

export function parseTicket(text, where, kind = 'build') {
  const { title, fields } = parseHeader(text, where);
  const status = fields.status;
  if (!status) throw new InputError(`${where}: no Status: line (header lines must come before the first heading or prose line)`);
  if (!STATUSES.includes(status)) throw new InputError(`${where}: Status "${status}" is not one of ${STATUSES.join(', ')}`);
  for (const key of REQUIRED[kind]) {
    if (!fields[key.toLowerCase()]) {
      throw new InputError(`${where}: no ${key}: line (header lines must come before the first heading or prose line; a line below prose is ignored)`);
    }
  }
  return {
    title,
    status,
    blockedBy: numbers(fields['blocked by'], where),
    repo: fields.repo || null,
    branch: fields.branch || null,
    waitsFor: kind === 'pr' ? waitsFor(fields['waits for']) : null,
    fields,
    text: String(text),
  };
}

// `Waits for: owner/repo#N` or the PR's URL. `pr` is always the `owner/repo#N` form; a malformed value is kept as
// written with no `pr`, so the engine can report it by line.
function waitsFor(value) {
  if (!value) return null;
  return { value, pr: parsePrRef(value) };
}

function numbers(value, where) {
  if (!value || /^none$/i.test(value)) return [];
  const list = value.split(/[\s,]+/).filter(Boolean);
  const bad = list.find((n) => !/^\d+$/.test(n));
  if (bad) throw new InputError(`${where}: Blocked by lists "${bad}"; use ticket numbers or none`);
  return list.map((n) => Number(n));
}

function numberOf(name, where) {
  const match = /^(\d+)-/.exec(name);
  if (!match) throw new InputError(`${where}: "${name}" does not start with a number and a dash`);
  return Number(match[1]);
}

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new InputError(`${path} is not valid JSON: ${err.message}`);
  }
}

// A state.json, refused when it comes from a newer layout than this engine knows (the same check as `state parse`).
function readState(path) {
  const raw = readJson(path);
  fieldsOf(raw, path);
  return raw;
}

function listDir(path, accept) {
  if (!existsSync(path)) return [];
  return readdirSync(path).filter((name) => accept(name, join(path, name))).sort();
}

function readPr(prDir, name) {
  const file = join(prDir, 'pr.md');
  const ticket = parseTicket(readFileSync(file, 'utf8'), file, 'pr');
  const builds = listDir(join(prDir, 'builds'), (n) => n.endsWith('.md')).map((fileName) => {
    const path = join(prDir, 'builds', fileName);
    const id = fileName.slice(0, -3);
    return { name: id, number: numberOf(id, path), path, ...parseTicket(readFileSync(path, 'utf8'), path) };
  });
  return { id: name, number: numberOf(name, file), dir: prDir, path: file, ...ticket, state: readState(join(prDir, 'state.json')), builds };
}

export function readFeature(dir) {
  const prsDir = join(dir, 'prs');
  if (!existsSync(prsDir)) throw new InputError(`${prsDir} does not exist: not a feature folder`);
  const prs = listDir(prsDir, (n, path) => statSync(path).isDirectory() && existsSync(join(path, 'pr.md'))).map((n) => readPr(join(prsDir, n), n));
  const numbers = prs.map((pr) => pr.number);
  const dup = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (dup !== undefined) throw new InputError(`${prsDir}: two PR tickets are numbered ${dup}`);
  return prs;
}

// The own fields of a state.json (everything but `builds`), or null when it holds none.
function ownState(state) {
  if (!state) return null;
  const { builds: _builds, ...own } = state;
  return Object.keys(own).some((key) => key !== 'schemaVersion') ? own : null;
}

function resolve(numbersList, siblings, from, where) {
  return numbersList.map((n) => {
    const hit = siblings.find((s) => s.number === n);
    if (!hit) throw new InputError(`${where}: ${from} is blocked by ticket ${n}, which does not exist`);
    return hit;
  });
}

// The tracker half of every PR ticket's snapshot, in number order. The dispatcher adds the live half (PR, CI, worktrees,
// one-shot results) per `ticket.id`, and `head` and `prState` on each blocker.
export function trackerSnapshots(dir) {
  const prs = readFeature(dir);
  return prs.map((pr) => {
    const buildStates = pr.state?.builds ?? {};
    return {
      ticket: { id: pr.id, status: pr.status, branch: pr.branch, state: ownState(pr.state), text: pr.text },
      repo: pr.repo,
      waitsFor: pr.status === STATUS.DRAFT ? pr.waitsFor : null,
      blockers: resolve(pr.blockedBy, prs, pr.id, pr.path).map((b) => ({
        id: b.id,
        status: b.status,
        repo: b.repo,
        branch: b.branch,
        handedOff: b.status === STATUS.NEEDS_HUMAN && ownState(b.state)?.end === 'handoff',
      })),
      buildTickets: pr.builds.map((b) => ({
        id: `${pr.id}/${b.name}`,
        status: b.status,
        branch: b.branch,
        state: buildStates[b.name] ?? null,
        blockedBy: resolve(b.blockedBy, pr.builds, b.name, b.path).map((s) => `${pr.id}/${s.name}`),
        text: b.text,
      })),
    };
  });
}

// Written whole, to a temporary file and then renamed, so a crash never leaves half a file.
export function writeAtomic(path, content) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function withStatus(text, status, where) {
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) break;
    if (/^Status:/.test(lines[i])) {
      lines[i] = `Status: ${status}`;
      return lines.join('\n');
    }
  }
  throw new InputError(`${where}: no Status: line to change`);
}

function statusText(path, status, ticket) {
  if (!STATUSES.includes(status)) throw new InputError(`cannot set status "${status}" on ${ticket}`);
  return withStatus(readFileSync(path, 'utf8'), status, path);
}

// Writes the decisions of a plan: each ticket's new status, and the PR ticket's `state.json` (its own state from the PR
// decision, a build ticket's state under `builds`). A decision with nothing to write writes nothing. All of the plan is
// checked before the first file is written, so a bad entry changes no file. Returns what changed.
export function applyDecisions(dir, input) {
  const decisions = Array.isArray(input) ? input : input?.decisions ?? [input];
  const prs = new Map(readFeature(dir).map((pr) => [pr.id, pr]));
  const writes = [];
  const changes = [];
  for (const d of decisions) {
    if (!d || d.kind !== 'pr') continue;
    const pr = prs.get(d.ticket);
    if (!pr) throw new InputError(`decision for ${d.ticket}: no such PR ticket in ${dir}`);
    if (d.setStatus) {
      writes.push({ path: pr.path, content: statusText(pr.path, d.setStatus, d.ticket) });
      changes.push({ ticket: d.ticket, file: pr.path, status: d.setStatus });
    }
    const builds = { ...(pr.state?.builds ?? {}) };
    let buildsChanged = false;
    for (const b of d.builds ?? []) {
      const name = String(b.ticket).slice(pr.id.length + 1);
      const build = pr.builds.find((x) => x.name === name);
      if (!build || !String(b.ticket).startsWith(`${pr.id}/`)) throw new InputError(`decision for ${b.ticket}: no such build ticket in ${pr.id}`);
      if (b.setStatus) {
        writes.push({ path: build.path, content: statusText(build.path, b.setStatus, b.ticket) });
        changes.push({ ticket: b.ticket, file: build.path, status: b.setStatus });
      }
      if (b.state) {
        builds[name] = b.state;
        buildsChanged = true;
      }
    }
    if (d.state || buildsChanged) {
      const { schemaVersion: _version, ...own } = d.state ?? ownState(pr.state) ?? {};
      const next = { schemaVersion: SCHEMA_VERSION, ...own };
      if (Object.keys(builds).length) next.builds = builds;
      const file = join(pr.dir, 'state.json');
      writes.push({ path: file, content: `${JSON.stringify(next, null, 2)}\n` });
      changes.push({ ticket: d.ticket, file, state: true });
    }
  }
  for (const { path, content } of writes) writeAtomic(path, content);
  return changes;
}
