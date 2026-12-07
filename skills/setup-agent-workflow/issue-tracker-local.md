# Issue tracker: local files

Tickets and specs live as markdown files under `.scratch/`, which is not committed. Skills ask for tracker operations by name (the list is at the end); this file says how each one works on files. In a workspace of several repos, `.scratch/` sits in the workspace root, not inside one repo.

## Layout

```
.scratch/<feature-slug>/
  spec.md                      the feature ticket: the spec
  prs/<NN>-<slug>/
    pr.md                      PR ticket
    state.json                 loop state for this PR
    builds/<NN>-<slug>.md      build tickets
```

- Numbers start at `01`. PR tickets are numbered in dependency order (blockers first), build tickets within their PR ticket. Never renumber; a new ticket takes the next free number.
- A ticket's parent is the directory it sits in. One ticket per file, never a combined file.
- Only the dispatcher reads and writes `.scratch/`. Builders run in separate worktrees that do not see it, so each builder gets its ticket text in its brief and returns questions and results to the dispatcher, who records them.

## Ticket files

No frontmatter. A title line, then plain `Key: value` lines, then the body, then comments.

```markdown
# 02: Retry failed sends

Status: ready
Blocked by: 01
Repo: service-notifications
Branch: sender-retries/02-retry-failed-sends
MOSCOW: SHOULD

## What to build

The behaviour this ticket makes work, from the user's side.

## Acceptance criteria

- [ ] First criterion
- [ ] Second criterion

## Comments

### 2026-01-15T10:30Z dispatcher

Text of the comment.
```

- `Status:` is one of the statuses below. `spec.md` takes it too, for people only; the loop ignores it.
- `Blocked by:` lists numbers, or `none`. In `pr.md` the numbers are PR tickets (release order). In a build file they are sibling build tickets in the same `builds/` directory (build order). A build ticket never lists a ticket of another PR.
- `Waits for:` (PR tickets only, optional) is `owner/repo#N`: a pull request, in any repo, that has to merge first. It matters only while the ticket is `draft`; on any other status it is ignored. While that PR is open the loop leaves the ticket `draft` and watches the PR; when it merges the loop sets the ticket to `ready` and builds it; when it closes without merging the ticket goes to `needs-human` with a question (remove the line and set `ready`, or drop it). A value that is not `owner/repo#N`, or a PR the loop cannot read, is reported with the ticket and the line and the ticket stays `draft`. It names one PR, and a build ticket's `Waits for:` line is ignored. `Blocked by:` still orders tickets of the same feature.
- `Repo:` (PR and build tickets) is the repo's directory name under the workspace root, or `.` when `.scratch/` sits in the one repo.
- `Branch:` is written when the ticket is created. Default for a PR ticket: `<feature-slug>/<NN>-<slug>`. For a build ticket: its PR ticket's branch plus `-b<NN>`. It never changes once work has started; before that a project's mirror may replace it (see Mirror).
- `MOSCOW:` (PR tickets; also allowed in `spec.md`) is the priority `to-tickets` picked: `MUST`, `SHOULD`, `COULD` or `WONT`. The loop ignores it; a mirror may show it.
- A mirror may add its own header lines (a link to the ticket it made, a project name). The loop ignores any header line it does not know.
- Comments append under `## Comments`, each as `### <UTC time> <author>`.
- `spec.md` has `Status:` and then the spec in the `to-spec` template.

## Statuses

| Status | Meaning | Where it applies |
| --- | --- | --- |
| `draft` | Not in the loop's queue: a build ticket waiting for its PR ticket's go-ahead, or a PR ticket nobody has promoted (one with a `Waits for:` line is promoted by the loop when that PR merges) | PR, build |
| `ready` | PR ticket approved to build | PR |
| `building` | A builder is working | PR, build |
| `built` | Build ticket built and merged into its PR branch | build |
| `in-review-loop-1`, `-2`, `-3` | PR ticket in the review-and-fix loop; the number is the loop | PR |
| `needs-human` | A person's turn: paused on a question (`resume` and `asked` in the loop state), handed off (`end` is `handoff`, ready to merge) or dropped (`end` is `skip`) | PR, build |
| `done` | Finished, and for a PR ticket merged: the loop sets it when it sees the PR merged | any |
| `closed` | Won't be done: closed, parked, out of scope or duplicate | any |

The `dev-loop` engine reasons about exactly these words and nothing else; a `Status:` line with any other word is refused.

`to-tickets` creates PR tickets as `ready` (a `COULD` one as `draft`) and build tickets as `draft`. The loop moves them from there; a PR ticket's go-ahead is `/dev-loop`, typed by a person.

## state.json

Loop memory for one PR ticket. Every field is optional; a missing one is its default, and unknown keys are ignored.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Layout version of the file, now `1`. The loop writes it every time and refuses a file with a newer one; a file without it reads as 1 |
| `cycle` | Review-and-fix cycle number, from 1 |
| `round` | Fix passes charged in this cycle (the loop number is derived from it) |
| `verdict` | `PASS` or `FAIL`, the last valid review |
| `reviewed` | Head commit that review covered |
| `bad` | Invalid reviews in a row |
| `resume` | `build`, `review` or `fix`: where a paused PR ticket picks up |
| `stack`, `onto`, `up` | Blocker PR ticket this PR sits on, its head this PR contains, the default-branch commit merged in after the blocker merged |
| `rt`, `base` | Base branch a person was asked to retarget to; a non-default base a person accepted |
| `asked`, `answered` | Fingerprints of the open and the last answered question |
| `ar` | Fingerprint of the last "address the review" request acted on |
| `end` | Why the loop stopped for good: `handoff` or `skip` |
| `run`, `at` | Subagent last dispatched (`build`, `review`, `fix`, `update_base`) and when (unix seconds) |
| `redo` | Re-dispatches without a result |
| `ciw` | When CI waiting was last restarted (unix seconds) |
| `ans` | A person's answer is waiting for the fix carrying it to return |
| `np` | Nit pass: 0 none, 1 owed, 2 done |
| `rr` | Head whose failed CI jobs were re-run |
| `fb` | Feedback fix passes the PR watcher has started (never reset) |
| `reason` | Why the status is `needs-human`, in one line |
| `builds` | Object keyed by build file name (`01-slug`); each value holds the build ticket's own state: `redo`, `at`, `asked`, `answered`, `built` (the PR-branch commit that holds it), `end` (`skip`), `reason` |

```json
{
  "cycle": 1,
  "round": 2,
  "verdict": "FAIL",
  "reviewed": "abc1234",
  "run": "fix",
  "at": 1794218400,
  "builds": { "01-queue-retries": { "built": "9f8e7d6" } }
}
```

Write it whole, to a temporary file then renamed, so a crash never leaves half a file. A file does not notify anyone: when the status becomes `needs-human`, the loop also posts a marked PR comment and tells the feature's thread.

## Ids

A PR ticket's id is its directory name (`02-retry-failed-sends`). A build ticket's id is `<PR id>/<file name without .md>` (`02-retry-failed-sends/01-queue`); its key in `builds` is the file name without `.md`. The dev-loop engine (`dev-loop.js`, in the `dev-loop` folder of the agent setup; the dev-loop skill names the path) does the read and write operations below for the loop: `local snapshot <feature folder>` reads the tickets and state into snapshots, and `local apply <feature folder> <plan.json>` writes a plan's statuses and `state.json` files back. It refuses a `state.json` with a newer `schemaVersion` and a `pr.md` without its `Blocked by:` or `Repo:` line (a build file needs `Blocked by:`); header lines must come before the first heading or prose line.

## Operations

| Operation | On files |
| --- | --- |
| create ticket | Feature: create `.scratch/<feature-slug>/` and `spec.md`. PR: create `prs/<NN>-<slug>/` with `pr.md`. Build: create `builds/<NN>-<slug>.md`. Set `Status:`, `Blocked by:`, `Repo:` and `Branch:` |
| link parent and child | Put the file in the parent's directory |
| mark blocked by | Edit the `Blocked by:` line, using numbers |
| read ticket | Read the file, including `## Comments` |
| list tickets | List the parent's directory; read each `Status:`. The frontier is every ticket that is not `done` or `closed` with all its blockers `done` |
| set status | Edit the `Status:` line |
| get loop state | Read the PR's `state.json`; none when the file is absent |
| set loop state | Replace the PR's `state.json` |
| get branch name | Read the ticket's `Branch:` line |
| comment | Append under `## Comments` |
| close | Set `Status:` to `done` or `closed`, append the reason as a comment |

## Mirror

Mirror: none

A mirror is a one-way view of these tickets kept somewhere else. Set `Mirror:` to the skill that runs it. The skills run its sync after `to-tickets` writes the tickets and at the start of every `dev-loop` run, and again after a tick that opens a PR or changes a ticket's status. A mirror reads the feature folder and decides nothing about the work; it is idempotent; it writes only its own link line in a ticket's header, and may replace a PR ticket's `Branch:` (and its build tickets' branches) before work starts on it; it asks for what it cannot know and never defaults it.
