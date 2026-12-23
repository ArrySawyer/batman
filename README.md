# Batman

Generic agent skills and a dev loop engine: grill a plan with `/grill-with-docs`, then `/to-feature` has agents build, review and hand off a PR for you to merge.

*The name comes from the British Army: a batman was the soldier assigned to an officer as a personal assistant, through both world wars, taking care of everything so the officer could get on with the job. These agents do the same for you.*

![Node 20+](https://img.shields.io/badge/node-20%2B-339933)
![No dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)
![Agent Skills format](https://img.shields.io/badge/skills-Agent%20Skills%20format-blue)

Skills are small instruction files your coding agent follows. The dev loop is a background engine that builds a feature's tickets with sub-agents and reviews each PR before it reaches you. It is generic: project-specific wording lives in the project's own repo ([How a project adds to it](#how-a-project-adds-to-it)).

**You need:** git, Node 20+ (for the dev loop) and a coding agent that supports skills. The dev loop also needs an agent that can start sub-agents.

## How the workflow works

You describe what you want, or link a ticket. `/grill-with-docs` grills you until you agree on what to build, then `/to-feature` builds it, and you only see the PR.

```mermaid
flowchart LR
    A["<b>1. Grill</b><br/>/grill-with-docs<br/>describe it or link a ticket,<br/>answer the questions"] --> B["<b>2. Build</b><br/>/to-feature<br/>spec, tickets,<br/>builder sub-agents"]
    B --> C["<b>3. Review loop</b><br/>review and fix,<br/>up to 3 rounds"]
    C --> D["<b>4. PR ready</b><br/>you merge, or comment<br/>and it goes back to 3"]
```

1. **Grill (`/grill-with-docs`).** You describe what you want, or link a ticket, and answer the agent's questions until you share one understanding and nothing is left assumed. As terms and decisions settle, it writes them to the project's glossary and decision records (ADRs). When you are done, it asks "Go ahead and build it?".
2. **Build (`/to-feature`).** On your yes, [`to-feature`](skills/to-feature/SKILL.md) takes over. It runs [`to-spec`](skills/to-spec/SKILL.md) (writes the spec from the grill), [`to-tickets`](skills/to-tickets/SKILL.md) (PR tickets, each holding build tickets, ordered by `Blocked by:`) and [`dev-loop`](skills/dev-loop/SKILL.md) (a background loop thread). It asks you only about an open decision or an unclear release order.
3. **Build.** One builder sub-agent per unblocked build ticket, each in its own git worktree and branch (the optional `maxParallel` caps how many run at once). The draft PR opens once the first build ticket is merged into the PR branch.
4. **Review loop.** A reviewer runs the six-stage [`code-review`](skills/code-review/SKILL.md) on the whole PR; blocking findings go to a fixer, then to another review. At most three rounds (`maxRounds`). If the last still fails, the ticket goes to `needs-human`.
5. **Hand-off.** A clean review and green CI (or no CI after a grace period) mark the PR ready, and you get one message with the link. Merging is yours.
6. **After hand-off.** `pr-watch`, a background command that runs while your session is open (setup: [`dev-loop/README.md`](dev-loop/README.md)), checks the PRs every `sweepMinutes` (15 by default) and wakes the loop on a comment, review, push, CI change, merge or close. A simple comment becomes a fix pass. Type `address the review` to fix all pending comments at once, or `continue` to resume a stopped loop.

**Guardrails.** Agents never merge, approve, request changes or close a PR, and never push to protected branches (`main`, `master`, the default branch, `staging`, `production`, `release/*`, `gh-pages`). In the reference setup a gateway in front of GitHub enforces this; another project needs its own equivalent ([`dev-loop/README.md`](dev-loop/README.md)). Agent comments start with a marker (`🤖 dev-loop`), and agents never edit, delete or resolve a person's comments. You are messaged only for decisions, blockers and hand-off.

**Feature folder.** State lives in `.scratch/<feature-slug>/` (gitignored): `spec.md`, then `prs/<NN>-<slug>/` per PR ticket with a `pr.md`, a `state.json` and `builds/*.md`. Each ticket has a `Status:` line; a ticket at `needs-human` is waiting for you. Layout and all ten statuses: [`issue-tracker-local.md`](skills/setup-agent-workflow/issue-tracker-local.md).

**Config.** [`dev-loop/config.json`](dev-loop/config.json) sets the builder, reviewer, specialist and fixer provider and model (`specialist` runs the Standards, Spec, Best practices and Production reviews), `maxRounds` (1 to 3) and the other loop limits.

## Quick start

1. `git clone <repo url> ~/code/batman && cd ~/code/batman`. Anywhere works if `BATMAN_HOME` points to it in your agent's environment.
2. `bin/link-skills.sh` links the skills into your agent. Run it again after pulling; it prints only what it changes.
3. In a project, run `/setup-agent-workflow` once. It asks where tickets live (local files by default), writes `docs/agents/issue-tracker.md` and adds a pointer to `AGENTS.md` or `CLAUDE.md`.
4. Optional but needed for the dev loop on most setups: add `docs/agents/dev-loop.md` naming your agent's tools for starting sub-agents, messaging and GitHub access (see [`dev-loop/README.md`](dev-loop/README.md)).
5. Run `/grill-with-docs` on what you want or a linked ticket, answer until you are done, then say yes to build it.
6. Review and merge the PR, or comment on it and let the watcher pick the comments up.

## Use it with any agent

- `AGENTS.md` is the cross-agent instructions file most coding agents read; `CLAUDE.md` only imports it. Any model works behind an agent that supports skills.
- Skills use the open [Agent Skills](https://agentskills.io/specification) format. `link-skills.sh` links them into `~/.agents/skills` and `~/.claude/skills`, so agents reading either folder find them.
- The dev loop also needs an agent that can start sub-agents and message threads (the project's `docs/agents/dev-loop.md` names those tools). The reviewer must be a different model from the builder and fixer (within one vendor that means a different tier; [`config.js`](dev-loop/lib/config.js) checks by name, not vendor).

## Skills

You type two commands for a feature. Every other skill is used by those two, or by the agents they start, so you rarely call them yourself.

**1. The grill: [`/grill-with-docs`](skills/grill-with-docs/SKILL.md).** Runs these together:
- [`grilling`](skills/grilling/SKILL.md): the interview itself. Questions in rounds, each with a recommended answer, until you share one understanding.
- [`domain-modeling`](skills/domain-modeling/SKILL.md): writes the glossary and ADRs as you go, by default under `docs/domain/` in the repo (a project can move them with `docs/agents/domain.md`).

**2. The build: `/to-feature`.** Runs these in order, without stopping:
- [`to-spec`](skills/to-spec/SKILL.md): writes the spec from the grill.
- [`to-tickets`](skills/to-tickets/SKILL.md): splits the spec into PR tickets and build tickets, with their order.
- [`dev-loop`](skills/dev-loop/SKILL.md): builds the tickets with sub-agents, reviews and fixes each PR, then hands off. The agents it starts use:
  - [`tdd`](skills/tdd/SKILL.md): builders work test-first. It consults [`codebase-design`](skills/codebase-design/SKILL.md) for module and interface vocabulary.
  - [`code-review`](skills/code-review/SKILL.md): the reviewer's six-stage review (standards, spec, best practices, production, overall, validation), ending in PASS or FAIL.
  - [`pr`](skills/pr/SKILL.md): the PR title, body and the loop's status comment.

**Typed directly, now and then:**
- [`setup-agent-workflow`](skills/setup-agent-workflow/SKILL.md): once per project, to choose where tickets live.
- [`prototype`](skills/prototype/SKILL.md): a throwaway prototype that answers one design question.
- [`writing-for-agents`](skills/writing-for-agents/SKILL.md): when writing or editing skills, `AGENTS.md` and other docs that agents follow.

## How a project adds to it

The skills read optional files in the project's `docs/agents/`, and do the plain thing when they are missing:

- `issue-tracker.md`: where tickets live, and an optional `Mirror: <skill>` line for a one-way view of them elsewhere.
- `pr.md`: the PR checklist, test command, title scopes and ticket links.
- `dev-loop.md`: the tools and names behind each dev loop step (starting sub-agents, messaging, GitHub access, paths).
- `prototype.md`: where prototypes go and how they are judged.
- `domain.md`: where the glossary and ADRs live, when not `docs/domain/` in the repo (for example one tree for a workspace of several repos).

A project's own skills live in its own repo. Pass their folder before this repo's to `bin/link-skills.sh`; the first folder wins a name clash: `bin/link-skills.sh <project>/.agents/skills <this repo>/skills`.

## Running heavy commands safely

Agents running builds and tests in parallel can exhaust a machine's memory. `bin/safe-run <command...>` runs any heavy command behind one machine-wide lock and a memory limit, so runs queue instead of piling up. `bin/safe-jest` and `bin/safe-vitest` wrap it with each test tool's own safe settings. Run them from the package under test; the `tdd` skill and the dev loop briefs tell agents to use them.

<details>
<summary>Full reference: <code>safe-run</code>, <code>safe-jest</code>, <code>safe-vitest</code> and their environment variables</summary>

`bin/safe-run [--] <command...>` puts any heavy command (a build, `tsc`, a linter, a test run) behind one machine-wide `flock` lock and a memory limit. Runs queue on the lock up to a wait limit (the wait is logged), then exit 75. The command runs unchanged, with no arguments added, in a user-level `systemd-run` scope with a memory maximum and no swap (without `systemd-run` it says so on one line and runs anyway). The exit status is the command's; 137, 143 and 134 each get a note that the run was probably killed for memory (134 is Node running out of heap), and keep their status. Unless the caller has set them, it also exports a Node heap limit of about three quarters of the memory limit (a per-process limit, so a single Node process fails with its own error before the system kills it; with several processes the memory limit can still be hit first), `MALLOC_ARENA_MAX=2`, and vitest's worker limits (`VITEST_MAX_THREADS`, `VITEST_MAX_FORKS`, `VITEST_MIN_THREADS`, `VITEST_MIN_FORKS` for vitest 0.32 to 3, `VITEST_MAX_WORKERS` for vitest 4; the maximums are not exported when `safe-vitest` was given its own maximum, nor the minimums its own minimum, because vitest applies these variables over the command line and the config). Children that outlive the command inherit the lock and keep it until they exit (`flock -o`/`--close` is not used on purpose). If systemd is older than 253 and rejects `OOMPolicy=kill`, the memory limit is still applied without it. The lock file must be on a local filesystem.

Two thin wrappers add each test tool's own safe settings, then call `safe-run`, so one lock covers every tool: a jest run, a vitest run and a build wait for each other. Run them from the directory of the package under test.

- `bin/safe-jest [jest args...]`: adds `--ci` and a worker cap (a caller's own worker argument wins) and drops the watch flags (`--watch`, `--watchAll`, `--watch-all`). 137 also says to retry with `--maxWorkers=1`.
- `bin/safe-vitest [vitest args...]`: runs `vitest run` (never watch mode, no `--ci`), drops `--watch` and `-w` and adds the worker flags the installed vitest version accepts (the table is in the script's header). A caller's own maximum (`--maxWorkers`, `--poolOptions.*.max*`) wins: `safe-vitest` then adds no maximum and `safe-run` exports no `VITEST_MAX_*` variable; the same holds for the caller's own minimum (`--minWorkers`, `--poolOptions.*.min*`) and the minimum of 1. Other arguments (`--poolOptions.*.isolate`, `--fileParallelism`, `--threads`) do not limit workers, so the cap still applies. A `VITEST_*` variable you set yourself is always kept. A leading `run`, `watch` or `dev` from the caller is dropped, so the result is always one `vitest run`.

The `tdd` skill and the dev loop's builder and fixer briefs tell agents to use these for every heavy run.

| Environment variable | Default |
| --- | --- |
| `SAFE_RUN_MEMORY_MAX` | `3G` |
| `SAFE_RUN_WAIT_SECONDS` | `900` |
| `SAFE_RUN_LOCK_FILE` | `/tmp/safe-run.lock`, shared by all three scripts |
| `SAFE_RUN_WORKERS` | `2` (the vitest worker limits `safe-run` exports, and the worker count `safe-vitest` uses; `safe-jest` sets it from its own `SAFE_JEST_WORKERS`) |
| `SAFE_RUN_SYSTEMD_RUN` | `systemd-run` |
| `SAFE_JEST_WORKERS` | `2`, the jest worker cap (`safe-jest` ignores `SAFE_RUN_WORKERS`) |
| `SAFE_JEST_MEMORY_MAX`, `SAFE_JEST_WAIT_SECONDS`, `SAFE_JEST_SYSTEMD_RUN`, `SAFE_JEST_LOCK_FILE` | the matching `SAFE_RUN_*` value; `safe-jest`'s own name wins, and its lock-file variable gives it a lock of its own |
| `SAFE_JEST_CMD` | `yarn jest` with a `yarn.lock` in the directory or a parent, `pnpm exec jest` with `pnpm-lock.yaml`, else `npx --no-install jest` |
| `SAFE_VITEST_CMD` | the same, with `vitest` |
| `SAFE_VITEST_VERSION` | the version of the `vitest` package found from the current directory |

</details>

## Tests

- `cd dev-loop && npm test`: the engine, and the checks that the skills stay generic (no company, person, tracker or tool names).
- `bin/test-link-skills.sh`: the linker, against a throwaway `$HOME`.
- `bin/test-safe-jest.sh`: `bin/safe-jest` end to end, with stubs for jest and `systemd-run`.
- `bin/test-safe-run.sh`: `bin/safe-run` and `bin/safe-vitest` end to end, with stubs, and `safe-vitest` against the real vitest versions installed in a front-end checkout (`REAL_VITEST_ROOT`) when one is present.
