# Tracker operations

The contract between the workflow skills and a project's tracker. A skill asks for an operation by name ("create a PR ticket", "set status") and never names a tracker call (`save_issue`, `gh issue`, a label string). The project's `docs/agents/issue-tracker.md` says how each operation is done there.

When a project has no `docs/agents/issue-tracker.md`, use local files ([issue-tracker-local.md](./issue-tracker-local.md)), say so, and suggest `/setup-agent-workflow`. Never create tickets in an external tracker that was not configured.

## Tiers

- **Feature**: the specification ticket. Holds the spec.
- **PR ticket**: one pull request, one repo, one branch. Child of a feature.
- **Build ticket**: one agent build. Child of a PR ticket, built on its own branch and merged into the PR branch.

A one-PR feature has one PR ticket. A PR ticket whose work fits one build ticket may have no build tickets and is then built directly.

## Statuses

One vocabulary, whatever the tracker. An adapter maps each name to its own labels or states.

| Status | Meaning |
| --- | --- |
| `draft` | Not in the loop's queue: a build ticket waiting for its PR ticket's go-ahead, or a PR ticket nobody has promoted yet |
| `ready` | PR ticket approved to build |
| `building` | A builder is working |
| `built` | Build ticket built and merged into its PR branch |
| `in-review-loop-1`, `-2`, `-3` | PR ticket in the review-and-fix loop; the number is the loop |
| `needs-human` | A person's turn: a question, human-only work, or ready to merge. The reason is in the loop state |
| `done` | Finished, and for a PR ticket merged |
| `closed` | Won't be done: closed, parked, out of scope or duplicate |

`done` and `closed` take a ticket out of the loop whatever else it says. A ticket is blocked when any ticket in its `Blocked by` is not `done`; that is read from the edges, never stored as a status.

## Operations

| Operation | Input | Result |
| --- | --- | --- |
| create ticket | tier, title, body, parent (PR and build), repo (PR) | the ticket's id |
| link parent and child | child, parent | child belongs to parent |
| mark blocked by | ticket, blockers | edges recorded; blockers are never in another PR ticket for build tickets |
| read ticket | id | body, status, blockers, parent, comments |
| list tickets | parent, optional status | the children, in number order |
| set status | ticket, status | status changed |
| get loop state | PR ticket | its state object, or none |
| set loop state | PR ticket, state | state replaced |
| get branch name | PR or build ticket | the branch to use; never invented |
| comment | ticket, text | appended |
| close | ticket, `done` or `closed`, reason | status set, reason commented |

Rules every adapter keeps:

- Only the dispatcher (the agent running `dev-loop`) sets status and loop state. Builders and reviewers return results to it.
- Blocking edges between PR tickets set release order; between build tickets of one PR ticket, build order; never between build tickets of different PR tickets.
- Loop state fields are defined in [issue-tracker-local.md](./issue-tracker-local.md); other adapters store the same fields somewhere they can read back.

## Mirror

A project may keep a second, one-way view of its local tickets somewhere else, for people who do not read `.scratch/`. That is a **mirror**. The workflow skills never name one. The project's `docs/agents/issue-tracker.md` says which runs, in a `## Mirror` section with one line, `Mirror: <skill name>`. `Mirror: none`, or no section, means there is none, and every mirror step below is skipped.

The skills run the mirror's **sync** for the feature folder at these points:

1. After `to-tickets` has written the tickets, and at the start of every `dev-loop` run (start or continue), before any builder starts. The sync must succeed: nothing builds until it has.
2. After a `dev-loop` tick that opened a PR or changed a ticket's status (handed off, merged, closed). The caller passes the PR URL of each PR ticket it knows. A failed sync here never stops the loop; it is tried again after the next change.

What a mirror may and may not do:

- It is one way: files to the other place. Nothing there is read back into the files, and nothing there is a source of loop state.
- It reads the feature folder and the facts its caller passes in (PR URLs). It decides nothing about the work.
- It is idempotent: running it again creates nothing twice and changes only what differs.
- In the files it writes only its own link line in a ticket's header (`<Name>: <id> <url>`) and, so a project can name branches its own way, it may replace a PR ticket's `Branch:` line, and the `-b<NN>` branches of its build tickets to match, while no work has started on that PR ticket. After work starts, a ticket's branch never changes.
- It asks for what it cannot know (a destination chosen per run) and never defaults it.
- It reports what it could not do, plainly, and never invents.
