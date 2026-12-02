---
name: to-tickets
description: Break a plan, spec, or the current conversation into tracer-bullet build tickets grouped into PR tickets (one pull request each), each declaring its blocking edges, written as local files, one per ticket, with their blocking edges. Use when the user asks to turn a spec or plan into tickets, says "to-tickets", or the spec is ready for the dev loop.
disable-model-invocation: true
---

# To Tickets

Break a plan, spec, or conversation into **tickets** under the **specification** (the feature):

- **Build tickets**: tracer bullets, each a narrow but complete path through every layer, and each what one agent builds in one context window.
- **PR tickets**: groups of build tickets that ship as **one pull request**, pushed, reviewed and released as a unit. Build tickets sit under their PR ticket; PR tickets sit under the feature. A PR ticket whose work fits one build ticket needs no build ticket under it: it is built directly as its own unit (still a PR ticket, not a build ticket).

Each ticket declares the tickets that **block** it. If `docs/domain/` exists, `docs/domain/GLOSSARY-MAP.md` has the ticket vocabulary.

## Process

### 1. Gather context

Work from whatever is already in the conversation context. If the user passes a reference (a spec path, an issue number or URL) as an argument, fetch it and read its full body and comments.

### 2. Explore the codebase (optional)

If you have not already explored the codebase, do so to understand the current state of the code. Ticket titles and descriptions should use the project's domain glossary vocabulary, and respect ADRs in the area you're touching. If `docs/domain/` exists, the glossary and ADRs live there (see the `domain-modeling` skill); a repo may also commit its own `docs/adr/`.

Look for opportunities to prefactor the code to make the implementation easier. "Make the change easy, then make the easy change."

### 3. Draft build tickets

Break the work into **tracer bullet** build tickets.

<build-ticket-rules>

- Each build ticket cuts a narrow but COMPLETE path through every layer (schema, API, UI, tests): vertical, NOT one horizontal layer
- A completed build ticket is demoable or verifiable on its own
- Each build ticket is sized to fit in a single fresh context window
- Any prefactoring should be done first

</build-ticket-rules>

Give each build ticket its **blocking edges**: the other build tickets that must complete before it can start. A build ticket with no blockers can start immediately.

**Wide refactors are the exception to vertical slicing.** A **wide refactor** is one mechanical change (rename a column, retype a shared symbol) whose **blast radius** fans across the whole codebase, so a single edit breaks thousands of call sites at once and no tracer-bullet build ticket can land green. Don't force it into one tracer-bullet build ticket; sequence it as **expand–contract**. First expand: add the new form beside the old so nothing breaks. Then migrate the call sites over in batches sized by blast radius (per package, per directory), each batch its own ticket blocked by the expand, keeping CI green batch to batch because the old form still exists. Finally contract: delete the old form once no caller remains, in a ticket blocked by every migrate batch. When even the batches can't stay green alone, keep the sequence but let them share an integration branch that all block a final integrate-and-verify ticket; green is promised only there.

### 4. Group the build tickets into PR tickets

Decide which build tickets ship together as one PR. This is your call, not the user's. Each **PR ticket** is one repo and one branch, reviewed (up to three loops (`maxRounds` fix passes, each followed by a review; the last loop ends with a final check review; if that still finds problems the PR ticket goes to `needs-human`)) and released as one unit: group build tickets that make sense to review and release together, and split where a reviewer or a release would want a seam. There is no PR size cap; keep each PR reviewable in one sitting.

Then set the edges for the two tiers:

- **Between PR tickets**: release order. A PR ticket blocked by another in the same repo is stacked on it; across repos the blocker is only the release order: both PRs are built and reviewed at once, and the user merges the blocker first.
- **Between build tickets of the same PR ticket**: build order. Unblocked build tickets build in parallel, so only add an edge where one build ticket really needs another's code.
- **Never between build tickets of different PR tickets.** When a build ticket needs a build ticket in another PR ticket, make the PR tickets block each other instead (or move the build ticket). The `dev-loop` ignores a cross-PR edge.

### 5. Check the breakdown yourself, and ask only when it matters

Do not ask the user to approve the grouping, the granularity of the build tickets, the blocking edges or the MOSCOW values. Those are yours to decide: apply the rules above, check the breakdown against them, fix what fails, and go on to publish. The user's go-ahead came before the tickets exist and they can edit any ticket afterwards, so a wrong call is cheap.

Check:

- Does each PR ticket make sense to review and release as one unit (not too big for one sitting, no seam a reviewer or release would want)?
- Is each build ticket a tracer bullet that fits one context window?
- Does each ticket depend only on tickets that genuinely gate it, with no edge between build tickets of different PR tickets?

Stop and ask the user before publishing only when something is a blocker or a genuine decision, and ask just that (once it is settled, their earlier go-ahead stays the last routine stop):

- the spec leaves open a decision that changes what gets built, not how it is split;
- the work spans repos and the release order between them is unclear from the spec.

If the user named a MOSCOW value, use it.

### 6. Write the tickets as local files

The tickets are local files under `.scratch/<feature-slug>/`, in the layout the `dev-loop` reads (`issue-tracker-local.md` in the `setup-agent-workflow` skill's folder has the full layout, the statuses and the operations). `.scratch/` is not committed, and in a workspace of several repos it sits in the workspace root. The specification is `spec.md` in the same folder (`to-spec` writes it).

- Each PR ticket is `prs/<NN>-<slug>/pr.md`, numbered from `01` in dependency order (blockers first); each of its build tickets is `prs/<NN>-<slug>/builds/<NN>-<slug>.md`, numbered from `01` within its PR ticket. One ticket per file, never a combined file. A new ticket takes the next free number; never renumber.
- Header lines, in this order, then the body (the template below): `Status:`, `Blocked by:`, `Repo:`, `Branch:`, `MOSCOW:` (PR tickets).
  - `Status:` PR tickets `ready`, except a PR ticket whose MOSCOW value is `COULD`, which is `draft` so it does not build until a person sets it to `ready`; build tickets `draft` (their PR ticket's go-ahead is the trigger; the loop moves them on).
  - `Blocked by:` ticket numbers within the tier (PR numbers in `pr.md`, sibling build numbers in a build file), or `none`. Never a number from another PR ticket in a build file.
  - `Repo:` the repo's directory name under the workspace root (the one the work goes in), or `.` when `.scratch/` sits in the one repo.
  - `Branch:` written now: `<feature-slug>/<NN>-<slug>` for a PR ticket; its PR ticket's branch plus `-b<NN>` for a build ticket. Never name a branch any other way. It never changes once work has started; the project's mirror may replace it before then (step 7).
  - `MOSCOW:` (PR tickets) the value you picked in step 5: `MUST`, `SHOULD`, `COULD` or `WONT`.
- Create the PR tickets first (blockers first), then each one's build tickets, blockers first. Do NOT create anything in an external tracker yourself: the loop does not read one. A project's mirror (step 7) does that.

Work the **frontier**: any ticket whose blockers are all done. For a purely linear chain that means top to bottom.

<local-ticket-template>

# <NN>: <Ticket title>

Status: <ready | draft>
Blocked by: <numbers, or none>
Repo: <repo directory name>
Branch: <branch>
MOSCOW: <MUST | SHOULD | COULD | WONT> (PR tickets only)

## What to build

The end-to-end behaviour this ticket makes work, from the user's perspective, not a layer-by-layer implementation list.

## Acceptance criteria

- [ ] Criterion 1
- [ ] Criterion 2

## Comments

</local-ticket-template>

Avoid specific file paths or code snippets: they go stale fast. Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits.

### 7. Run the mirror

Read `docs/agents/issue-tracker.md`. If it is missing, use local files as above, say so, and suggest `/setup-agent-workflow`; with no file there is no mirror, so skip the rest of this step. If it has a `## Mirror` section naming a mirror (`Mirror: <skill>`), read that skill and run its sync for this feature folder now, before anything is built (`tracker-operations.md` in the `setup-agent-workflow` skill's folder, **Mirror**). It may ask for something only the user can name (such as a destination); ask once. It may replace the PR tickets' `Branch:` lines (and their build tickets' branches); never build, or name a branch, before it has run. With no mirror (`Mirror: none` or no section), skip this step.

After writing the files, they are the record, and the user can edit any of them. Raise only what needs them, such as a `COULD` PR ticket left at `draft` for them to promote. If `to-feature` is running, carry on to `dev-loop` without waiting. Otherwise tell the user to type `/dev-loop` in this thread to build the tickets.
