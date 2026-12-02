// The dev-loop skill is a short entry plus on-demand files, and none of them names one setup's specifics: those are in the
// project's own notes (docs/agents/dev-loop.md), which the entry points to.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const skillDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'dev-loop');
const ENTRY_MAX_BYTES = 6 * 1024;
const specifics = [
  '(?<![A-Za-z])Harry',
  'T3',
  'delegate_task',
  'host\\.lima\\.internal',
  'Arsenal|arsenal',
  'Buildkite',
  'PushNotification',
  'AskUserQuestion',
  'link_pull_request',
  '~/code/monorepo',
  '/Users/',
  'gateway',
].join('|');

// Frontmatter is exempt.
const body = (text) => text.replace(/^---\n[\s\S]*?\n---\n/, '');
const mdFiles = readdirSync(skillDir).filter((f) => f.endsWith('.md') && !f.startsWith('.'));

describe('the dev-loop skill layout', () => {
  test('the entry file stays within 6 KB', () => {
    const size = readFileSync(join(skillDir, 'SKILL.md')).length;
    assert.ok(size <= ENTRY_MAX_BYTES, `SKILL.md is ${size} bytes`);
  });

  test('the entry links every reference file, and each link resolves', () => {
    const entry = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
    for (const file of mdFiles.filter((f) => f !== 'SKILL.md')) assert.ok(entry.includes(`](${file})`), `SKILL.md does not link ${file}`);
    for (const [, link] of entry.matchAll(/\]\(([^)#]+\.md)\)/g)) assert.ok(existsSync(join(skillDir, link)), `${link} is missing`);
  });

  test('the entry points to the project notes, and no file here is the setup-specific one', () => {
    assert.match(readFileSync(join(skillDir, 'SKILL.md'), 'utf8'), /docs\/agents\/dev-loop\.md/);
    assert.ok(!existsSync(join(skillDir, 'hero-t3.md')));
  });

  for (const file of mdFiles) {
    test(`${file} names no Hero or T3 specifics`, () => {
      const match = new RegExp(specifics).exec(body(readFileSync(join(skillDir, file), 'utf8')));
      assert.equal(match, null, match ? `found "${match[0]}"` : '');
    });
  }
});

// to-spec, to-tickets and to-feature are copied into other projects, so they name no person, company or Hero path.
describe('the to-spec, to-tickets and to-feature skills are portable', () => {
  const skillsDir = join(skillDir, '..');
  const portable = '(?<![A-Za-z])Harry|Hero|monorepo|\\.agents/|T3|gateway|/Users/|~/code';
  for (const name of ['to-spec', 'to-tickets', 'to-feature']) {
    test(`${name} names no Hero, Harry or workspace-specific path`, () => {
      const match = new RegExp(portable).exec(body(readFileSync(join(skillsDir, name, 'SKILL.md'), 'utf8')));
      assert.equal(match, null, match ? `found "${match[0]}"` : '');
    });
  }
});
