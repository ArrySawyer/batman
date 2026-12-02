# batman

The generic, tool-agnostic part of our agent workflow: skills and the dev loop engine that work on any project and any tracker. Nothing here names a company, a person, a tracker or one AI tool. A project that needs those keeps them in its own overlay repo and only that project loads them.

## Layout

- `skills/`: one folder per skill, each with a `SKILL.md` (open [Agent Skills](https://agentskills.io/specification) format).
- `dev-loop/`: the engine behind the `dev-loop` skill (`bin/dev-loop.js`, `bin/pr-watch.js`), its reference `README.md` and its tests. Node 20+, no dependencies.
- `bin/link-skills.sh`: links every skill into `~/.agents/skills` and `~/.claude/skills`.
- `bin/safe-jest`: runs jest one run at a time on the machine, inside a memory limit, so agents testing in parallel cannot exhaust RAM. See below.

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
| `code-review` | Four-stage review ending in a PASS or FAIL verdict |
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

## Running jest safely

Agents run jest through `bin/safe-jest [jest args...]`, from the directory of the package under test. It takes one machine-wide `flock` lock for the whole run (runs queue, up to a wait limit, then exit 75), adds `--ci` and a worker cap (a caller's own worker argument wins), drops the watch flags (`--watch`, `--watchAll`, `--watch-all`), and starts jest in a user-level `systemd-run` scope with a memory maximum and no swap (without it, it says so on one line and runs anyway). The exit status is jest's; 137 gets a note that the run was most likely killed for memory and should be retried with `--maxWorkers=1`. Children that outlive jest inherit the lock and keep it until they exit (`flock -o`/`--close` is not used on purpose). The `tdd` skill and the dev loop's builder and fixer briefs tell agents to use it for jest projects.

| Environment variable | Default |
| --- | --- |
| `SAFE_JEST_WORKERS` | `2` |
| `SAFE_JEST_MEMORY_MAX` | `3G` |
| `SAFE_JEST_WAIT_SECONDS` | `900` |
| `SAFE_JEST_LOCK_FILE` | `/tmp/safe-jest.lock` |
| `SAFE_JEST_CMD` | `yarn jest` with a `yarn.lock` in the directory or a parent, `pnpm exec jest` with `pnpm-lock.yaml`, else `npx --no-install jest` |
| `SAFE_JEST_SYSTEMD_RUN` | `systemd-run` |

## Tests

- `cd dev-loop && npm test`: the engine, and the checks that the skills stay generic (no company, person, tracker or tool names).
- `bin/test-link-skills.sh`: the linker, against a throwaway `$HOME`.
- `bin/test-safe-jest.sh`: `bin/safe-jest` end to end, with stubs for jest and `systemd-run`.
