# batman

The generic, tool-agnostic part of our agent workflow: skills and the dev loop engine that work on any project and any tracker. Nothing here names a company, a person, a tracker or one AI tool. A project that needs those keeps them in its own overlay repo and only that project loads them.

## Layout

- `skills/`: one folder per skill, each with a `SKILL.md` (open [Agent Skills](https://agentskills.io/specification) format).
- `dev-loop/`: the engine behind the `dev-loop` skill (`bin/dev-loop.js`, `bin/pr-watch.js`), its reference `README.md` and its tests. Node 20+, no dependencies.
- `bin/link-skills.sh`: links every skill into `~/.agents/skills` and `~/.claude/skills`.
- `bin/safe-run`, `bin/safe-jest`, `bin/safe-vitest`: run a heavy command (any command, jest, vitest) one run at a time on the machine, inside a memory limit, so agents running things in parallel cannot exhaust RAM. See below.

## Skills

| Skill | What it does |
| --- | --- |
| `setup-agent-workflow` | Run once per project: choose where tickets live (local files by default), write `docs/agents/issue-tracker.md`, add a pointer to `AGENTS.md` |
| `grilling` | Round-by-round interview to stress-test a plan |
| `to-feature` | From a grilled plan to a built feature in one go: `to-spec`, `to-tickets`, `dev-loop` |
| `to-spec` | Turns the conversation into a spec |
| `to-tickets` | Splits a spec into PR tickets of build tickets, with blocking edges |
| `dev-loop` | Builds a feature's tickets in parallel, then reviews and fixes each PR in up to three loops, then hands off |
| `pr` | PR title, body (Checklist, Runtime behaviour, Evidence) and the dev loop's status comment |
| `code-review` | Five-stage review ending in a PASS or FAIL verdict |
| `tdd` | Red-green test-driven development |
| `codebase-design` | Deep-module vocabulary |
| `prototype` | Throwaway prototype that answers one design question |
| `writing-for-agents` | How to write skills, `AGENTS.md` and docs agents follow |

## Install

1. Clone this repo to `~/code/batman` (or anywhere, and set `BATMAN_HOME` to it). There is no remote yet; until there is one, copy the folder.
2. Run `bin/link-skills.sh`. Run it again after pulling to pick up new skills. It is idempotent and prints only what it changes.
3. In a project, run `setup-agent-workflow`.

The dev loop's `$DL` is `node <this repo>/dev-loop/bin/dev-loop.js`.

## How a project adds to it

The skills read optional files in the project's `docs/agents/`, and do the plain thing when they are missing:

- `issue-tracker.md`: where tickets live, and an optional `Mirror: <skill>` line for a one-way view of them elsewhere.
- `pr.md`: the project's PR checklist, test command, title scopes and ticket links.
- `dev-loop.md`: the tools and names behind each dev loop step (starting sub-agents, messaging, GitHub access, paths).
- `prototype.md`: where prototypes go.

A project's own skills live in its own repo. To get them on every session, pass their folder before this repo's to `bin/link-skills.sh` (the first folder wins a name clash): `bin/link-skills.sh <project>/.agents/skills <this repo>/skills`.

## Running heavy commands safely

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

## Tests

- `cd dev-loop && npm test`: the engine, and the checks that the skills stay generic (no company, person, tracker or tool names).
- `bin/test-link-skills.sh`: the linker, against a throwaway `$HOME`.
- `bin/test-safe-jest.sh`: `bin/safe-jest` end to end, with stubs for jest and `systemd-run`.
- `bin/test-safe-run.sh`: `bin/safe-run` and `bin/safe-vitest` end to end, with stubs, and `safe-vitest` against the real vitest versions installed in a front-end checkout (`REAL_VITEST_ROOT`) when one is present.
