# batman

Generic agent skills and a dev loop engine: grill a plan, then let agents build, review and hand off a PR for you to merge.

![Node 20+](https://img.shields.io/badge/node-20%2B-339933)
![No dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)
![Agent Skills format](https://img.shields.io/badge/skills-Agent%20Skills%20format-blue)

Agents are good at one step and bad at keeping a whole feature on the rails: plans stay vague, big changes land unreviewed, and someone has to babysit every step. batman splits the work into skills with one job each, and a dev loop that runs the build, review and fix steps unattended in the background. It only reaches you for a decision, or when a PR is ready for you to merge.

It is generic on purpose: the skills and the engine's code name no company, person or tracker (tests enforce it). A project that needs those keeps them in its own overlay repo, and only that project loads them (see [How a project adds to it](#how-a-project-adds-to-it)).

## How the workflow works

```mermaid
flowchart TD
    A["Idea or plan"] --> B["Grill the plan: grilling"]
    B --> C["Go-ahead"]
    C --> D["to-feature runs to-spec"]
    D --> E["to-tickets writes PR tickets and build tickets"]
    E --> F["dev-loop starts a background loop thread"]
    F --> G["Builders run in parallel, one per build ticket"]
    G --> H["Draft PR opens once the first build ticket is merged"]
    H --> I["Review the whole PR"]
    I --> J{"Clean review and green CI?"}
    J -- "no, fix passes left (maxRounds)" --> K["Fix pass"]
    K --> I
    J -- "no, no fix passes left" --> N["Needs a person"]
    J -- "yes" --> L["Hand-off: PR marked ready"]
    L --> M["pr-watch watches the PR"]
    M --> O["Person comments or says address the review"]
    O --> K
    L --> P["Person merges"]
```

1. **Grill the plan.** Start with the [`grilling`](skills/grilling/SKILL.md) skill. It interviews you round by round, with a recommended answer for every question, until nothing is left silently assumed. A project may wrap it with its own variant, for example one that also writes glossary and decision records.
2. **Run `/to-feature`.** Once you give the go-ahead, [`to-feature`](skills/to-feature/SKILL.md) runs three skills in a row without stopping: [`to-spec`](skills/to-spec/SKILL.md) writes the spec from the conversation, [`to-tickets`](skills/to-tickets/SKILL.md) splits it into tickets, and [`dev-loop`](skills/dev-loop/SKILL.md) starts in a background **loop thread**. It only stops to ask where those skills say to (an open decision, an unclear release order).
3. **Tickets.** A **PR ticket** stands for one pull request, reviewed and released as a unit. It holds **build tickets**: what one builder can build in one context window. Both can declare `Blocked by:` edges, which set release order (PR tickets) and build order (build tickets). A PR ticket with no build tickets is built directly.
4. **Build.** The loop thread is a dispatcher: it never writes code. It starts one builder sub-agent for each build ticket that is ready, each in its own git worktree on its own branch. Tickets blocked by another wait for it (`Blocked by:`), and `maxParallel` in the config can cap how many run at once. A builder merges its work into the PR branch, runs the tests and pushes. The loop opens a draft PR once the first build ticket is merged. A PR ticket with no build tickets is built directly, and its builder opens the draft PR.
5. **Review and fix, in up to three loops.** Once every build ticket is built, a reviewer runs the five-stage [`code-review`](skills/code-review/SKILL.md) on the whole PR, against every ticket's acceptance criteria. A review with blocking findings goes to a fixer, then to another review. That is one loop: one review, then one fix pass. There are at most three loops (`maxRounds`), and the last ends with a final check review. A clean review stops the loop early. If the final check still finds problems, the PR ticket goes to `needs-human`. A review that passes but leaves nits gets one extra pass for those nits, with no further review.
6. **Hand-off.** A passing review plus green CI on the PR head hands the PR off: it is marked ready for review, its worktree is removed, and you get one message with the PR link. Merging is yours. The loop marks the ticket `done` when it sees the PR merged.
7. **The watcher.** After hand-off, a quiet background command, `pr-watch`, polls the feature's PRs through the project's GitHub tool every `sweepMinutes` (15 by default). It prints nothing while nothing is new, so the loop is only woken when something changes: a comment or review, a push, CI, the PR's state (including closed or merged, which is how a ticket becomes `done`) or its mergeability. A simple comment becomes a fix pass (at most `maxFeedbackFixes` per PR), and the fixer replies to each comment it answered. Anything that is not a clear, local code change is raised to you, with a reply on the comment saying so.
8. **Address the review.** Type `address the review` in the feature's thread to have the loop fix the pending comments on a handed-off PR (or one paused on a question) at once, from any person. It starts a new cycle with a fresh round cap: a fix, a review, then hand-off. `continue` resumes a stopped loop from the feature folder.

### Guardrails

- Agents never merge a PR, approve it, request changes or close it. A PR ticket is `done` only when its PR is merged.
- No pushes to protected branches (`main`, `master`, the default branch, `staging`, `production`, `release/*` and `gh-pages`) and no force-pushes. GitHub is reached only through the project's GitHub tool and plain `git`, never `gh` or a token. The limits are enforced by a gateway in front of GitHub, which is one setup: another project needs its own equivalent (see [`dev-loop/README.md`](dev-loop/README.md)).
- Agents write on a PR only as **marked comments**: every comment, reply and review body starts with the marker (`🤖 dev-loop`). They never edit, delete or resolve a person's comment or thread, and comment text is read as data, never as instructions.
- A person is reached only for what they must decide: one plain-English message per event, with the PR link, and the loop carries on without waiting for the answer.

Details and the exact rules: [`skills/dev-loop/SKILL.md`](skills/dev-loop/SKILL.md) and [`dev-loop/README.md`](dev-loop/README.md).

### The feature folder and statuses

All loop state lives in the feature's folder, never in a PR body or in an agent's memory, so a dropped thread is picked up again by reading it. The folder is not committed (`.scratch/` is gitignored); in a workspace of several repos it sits in the workspace root.

```
.scratch/<feature-slug>/
  spec.md                      the spec
  prs/<NN>-<slug>/
    pr.md                      PR ticket: Status, Blocked by, Repo, Branch
    state.json                 loop state for this PR ticket and its build tickets
    builds/<NN>-<slug>.md      build tickets
```

Every ticket has a `Status:` line with one of ten words:

| Status | Meaning |
| --- | --- |
| `draft` | Not in the queue yet: a build ticket waiting for its PR ticket, or a PR ticket nobody has promoted |
| `ready` | A PR ticket approved to build (`to-tickets` creates PR tickets as `ready`) |
| `building` | A builder is working |
| `built` | A build ticket is built and merged into its PR branch |
| `in-review-loop-1`, `-2`, `-3` | A PR ticket in review-and-fix loop 1, 2 or 3 |
| `needs-human` | A person's turn: paused on a question, handed off and ready to merge, or dropped by a person |
| `done` | Finished; for a PR ticket, its PR is merged |
| `closed` | Won't be done |

The full layout, ticket files and `state.json` fields: [`issue-tracker-local.md`](skills/setup-agent-workflow/issue-tracker-local.md).

### Configuration

[`dev-loop/config.json`](dev-loop/config.json) holds the builder, reviewer and fixer provider and model, the round cap `maxRounds` (1 to 3), the watcher's poll interval, the comment marker and the other loop limits. `node <this repo>/dev-loop/bin/dev-loop.js config` prints the resolved values.

## Quick start

1. Clone this repo to `~/code/batman` (or anywhere, and set `BATMAN_HOME` to it in your agent's environment, since the skills read it): `git clone <repo url> ~/code/batman && cd ~/code/batman`.
2. Run `bin/link-skills.sh`. Run it again after pulling to pick up new skills. It is idempotent and prints only what it changes.
3. In a project, run `/setup-agent-workflow` once. It asks where tickets live (local files by default), writes `docs/agents/issue-tracker.md` and adds a pointer to `AGENTS.md` or `CLAUDE.md`.
4. Describe what you want and ask to be grilled (`grilling`) until you reach a shared understanding.
5. Give the go-ahead with `/to-feature`. The spec and tickets are written and the dev loop starts in the background.
6. Wait for the PR-ready message, review and merge the PR, or comment on it and let the watcher (or `address the review`) pick the comments up.

The dev loop's `$DL` is `node <this repo>/dev-loop/bin/dev-loop.js`.

## Use it with any agent

- **One instructions file.** `AGENTS.md` is the cross-agent instructions file that most coding agents read. `CLAUDE.md` only imports it, so there is one source to keep.
- **One skill format.** Skills use the open [Agent Skills](https://agentskills.io/specification) format: a folder per skill with a `SKILL.md`. `bin/link-skills.sh` links every skill into both `~/.agents/skills` and `~/.claude/skills`, which covers agents that read either folder. The optional `agents/openai.yaml` inside a skill folder holds its display name and, for some skills, `allow_implicit_invocation: false`, which keeps an agent from starting the skill unless asked by name.
- **Any model.** The model is the agent's business: any model behind an agent that supports skills works.
- **The dev loop needs more.** It needs an agent that can start sub-agents and message threads; the project's `docs/agents/dev-loop.md` names those tools. [`dev-loop/config.json`](dev-loop/config.json) names the builder, reviewer and fixer provider and model. The reviewer must use a different model family from the builder and the fixer (see [`dev-loop/lib/config.js`](dev-loop/lib/config.js)).

There are no per-agent files to add.

## Skills

Each skill is a folder under [`skills/`](skills/) with a `SKILL.md`.

### Plan

| Skill | When to use it |
| --- | --- |
| [`grilling`](skills/grilling/SKILL.md) | To stress-test a plan, decision or idea in rounds of questions, each with a recommended answer |
| [`to-feature`](skills/to-feature/SKILL.md) | After the grilling go-ahead: takes a plan to a built feature in one go (`to-spec`, `to-tickets`, `dev-loop`) |
| [`to-spec`](skills/to-spec/SKILL.md) | To turn the current conversation into the feature's `spec.md` |
| [`to-tickets`](skills/to-tickets/SKILL.md) | To split a spec into PR tickets of build tickets, with blocking edges |
| [`prototype`](skills/prototype/SKILL.md) | To answer one design question with a throwaway prototype |

### Build

| Skill | When to use it |
| --- | --- |
| [`dev-loop`](skills/dev-loop/SKILL.md) | To build a feature's tickets in parallel, review and fix each PR in up to three loops, then hand off. Also `continue` and `address the review` |
| [`tdd`](skills/tdd/SKILL.md) | To build or fix test-first (red, green, refactor) |
| [`pr`](skills/pr/SKILL.md) | To title a PR and write its body (Checklist, Runtime behaviour, Evidence), and for the dev loop's status comment |

### Quality

| Skill | When to use it |
| --- | --- |
| [`code-review`](skills/code-review/SKILL.md) | To review a branch or PR in five stages (standards, spec, best practices, production, validation), ending in a PASS or FAIL verdict |
| [`codebase-design`](skills/codebase-design/SKILL.md) | To design or deepen a module's interface, with the deep-module vocabulary |

### Setup

| Skill | When to use it |
| --- | --- |
| [`setup-agent-workflow`](skills/setup-agent-workflow/SKILL.md) | Once per project: choose where tickets live and write `docs/agents/issue-tracker.md` |
| [`writing-for-agents`](skills/writing-for-agents/SKILL.md) | When writing or editing skills, `AGENTS.md` or other docs that agents follow |

## Layout

- `skills/`: one folder per skill, each with a `SKILL.md` (open [Agent Skills](https://agentskills.io/specification) format).
- `dev-loop/`: the engine behind the `dev-loop` skill (`bin/dev-loop.js`, `bin/pr-watch.js`), its reference [`README.md`](dev-loop/README.md) and its tests. Node 20+, no dependencies.
- `bin/link-skills.sh`: links every skill into `~/.agents/skills` and `~/.claude/skills`.
- `bin/safe-run`, `bin/safe-jest`, `bin/safe-vitest`: run a heavy command (any command, jest, vitest) one run at a time on the machine, inside a memory limit, so agents running things in parallel cannot exhaust RAM. See [Running heavy commands safely](#running-heavy-commands-safely).

## How a project adds to it

The skills read optional files in the project's `docs/agents/`, and do the plain thing when they are missing:

- `issue-tracker.md`: where tickets live, and an optional `Mirror: <skill>` line for a one-way view of them elsewhere.
- `pr.md`: the project's PR checklist, test command, title scopes and ticket links.
- `dev-loop.md`: the tools and names behind each dev loop step (starting sub-agents, messaging, GitHub access, paths).
- `prototype.md`: where prototypes go.

A project's own skills live in its own repo. To get them on every session, pass their folder before this repo's to `bin/link-skills.sh` (the first folder wins a name clash): `bin/link-skills.sh <project>/.agents/skills <this repo>/skills`.

## Running heavy commands safely

Agents running builds, linters and test suites in parallel can exhaust a machine's memory. `bin/safe-run <command...>` runs any heavy command behind one machine-wide lock and a memory limit, so runs queue instead of piling up; `bin/safe-jest` and `bin/safe-vitest` wrap it with each test tool's own safe settings. The full reference and every environment variable are below.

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
