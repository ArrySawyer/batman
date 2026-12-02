// The generic setup (the ticket skills, the dev-loop skill and the engine) names no tracker, so a project with another
// tracker, or none, loads nothing about Linear. A project that mirrors its tickets owns the mirror skill and says so in
// its own docs/agents/issue-tracker.md.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const core = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules') return [];
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe('the core mentions no tracker by name', () => {
  const generic = files(join(core, 'skills'));
  generic.push(...files(join(core, 'dev-loop')).filter((f) => !f.includes('/test/') && /\.(js|md|json)$/.test(f)));
  for (const file of generic) {
    test(file.slice(core.length + 1), () => {
      const match = /\bLinear\b|CORE-\d|\bgitBranchName\b/.exec(readFileSync(file, 'utf8'));
      assert.equal(match, null, match ? `found "${match[0]}"` : '');
    });
  }
});

describe('the mirror hook is generic', () => {
  test('the local seed says there is no mirror, and the ticket and loop skills read the section', () => {
    assert.match(readFileSync(join(core, 'skills', 'setup-agent-workflow', 'issue-tracker-local.md'), 'utf8'), /^## Mirror\n\nMirror: none$/m);
    for (const skill of ['to-tickets', 'dev-loop']) {
      const text = readFileSync(join(core, 'skills', skill, 'SKILL.md'), 'utf8');
      assert.match(text, /## Mirror/, skill);
      assert.match(text, /Mirror: none|no mirror|none is configured|skip every mirror step/i, skill);
    }
  });
});

// Every skill in the core is for any project: no person, company, tool host or workspace path of one setup.
describe('every core skill names nothing of one setup', () => {
  const specifics = '(?<![A-Za-z])Harry|Hero|herodoctors|T3 Code|\\bT3\\b|monorepo|Arsenal|arsenal|/Users/|~/code/monorepo|host\\.lima|\\.agents/';
  const mdFiles = files(join(core, 'skills')).filter((f) => f.endsWith('.md'));
  for (const file of mdFiles) {
    test(file.slice(core.length + 1), () => {
      const text = readFileSync(file, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '');
      const match = new RegExp(specifics).exec(text);
      assert.equal(match, null, match ? `found "${match[0]}"` : '');
    });
  }
});
