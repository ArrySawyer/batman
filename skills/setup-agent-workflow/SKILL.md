---
name: setup-agent-workflow
description: Set up a project for the agent workflow skills: choose where tickets live (local files by default), write `docs/agents/issue-tracker.md`, and add a pointer to AGENTS.md or CLAUDE.md. Run once per project.
disable-model-invocation: true
---

# Setup agent workflow

Tell the workflow skills (`to-spec`, `to-tickets`, `dev-loop`, `code-review`) where tickets live. Explore, show a draft, get a yes, then write. Never overwrite a file the user already has without asking.

## 1. Explore

Read what exists: `git remote -v`, `AGENTS.md`, `CLAUDE.md`, `docs/agents/`, `.scratch/`, `.gitignore`. If `docs/agents/issue-tracker.md` already exists (for example one a project shipped for its own tracker), show it and ask whether to keep it; keep it unless they want to switch trackers, and write only the pointer block if that is missing.

## 2. Ask which tracker

Lead with the default and let them accept it in a word:

- **Local files** (default): tickets are markdown files under `.scratch/`. No account or CLI needed. Seed: [issue-tracker-local.md](./issue-tracker-local.md).
- **GitHub Issues**: no seed yet.

For a tracker with no seed, ask for a one-paragraph description of the workflow and write `docs/agents/issue-tracker.md` from it. It must say how to do every operation in [tracker-operations.md](./tracker-operations.md), and end with a `## Mirror` section (`Mirror: none` unless the project has one).

If `.scratch/` would sit in a repo the user does not own, offer `.git/info/exclude` instead of `.gitignore`. If it would sit in a folder that is not a git repo, there is nothing to ignore: skip the ignore step and tell the user.

## 3. Draft and confirm

Show the draft `docs/agents/issue-tracker.md` and the pointer block below. Let them edit.

## 4. Write

1. Write `docs/agents/issue-tracker.md` as a verbatim copy of the seed (change nothing in it), or from the user's description for a tracker with no seed.
2. Local files only: add `.scratch/` to `.gitignore` (or `.git/info/exclude`) if it is not there; skip this if the folder is not a git repo (see step 2).
3. Add the block below to the project's agent instructions file:
   - Both `AGENTS.md` and `CLAUDE.md` have content: put the block in `AGENTS.md`, and make sure `CLAUDE.md` imports it (a line `@AGENTS.md`; add it if missing).
   - Only one of them exists: put the block there. If `CLAUDE.md` only contains `@AGENTS.md`, that means `AGENTS.md`.
   - Neither exists: ask which to create.
   - Update an existing `## Agent workflow` block in place.

```markdown
## Agent workflow

Tickets: <one line, e.g. local markdown files under `.scratch/`>. See `docs/agents/issue-tracker.md`.
```

## 5. Done

Say which files were written. `docs/agents/issue-tracker.md` and the pointer block are project config and are committed, so offer to commit them. `.scratch/` is never committed. Tell the user that `docs/agents/issue-tracker.md` can be edited by hand later. Skills that need a tracker and find no `docs/agents/issue-tracker.md` should point the user at `/setup-agent-workflow`.
