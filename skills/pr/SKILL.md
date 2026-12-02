---
name: pr
description: "Title a PR in the `type(scope): summary` format and write or refresh its body: Checklist, Runtime behaviour, Evidence. Also defines the dev loop's status comment. Use when opening a PR, updating its title or body, or writing the status comment."
---

Set the title from the **Title** section below, then fill this template from the diff and the ticket, not from memory. Keep prose brief, skip preambles, and use the project's domain terms (its glossary, if it has one). Leave out the template's guidance comments.

If the project has `docs/agents/pr.md`, read it first: it adds the project's own checklist items, test command, title scopes, ticket links and wording, and wins where it differs from this skill.

````markdown
## Checklist

- [ ] Follows the conventions of every area it touches (the project's docs and skills).
- [ ] Every behaviour under "Runtime behaviour" has a test, and the project's checks pass for each touched package.
- [ ] Public contracts (API requests and responses, events, webhooks, SDK types) are unchanged or versioned.
- [ ] Migrations are safe on production-size tables (indexes built concurrently, no long locks).
- [ ] No secrets, tokens or personal data in the code, logs, screenshots or this description.

## Runtime behaviour

**Before:** <what happens today>

**After:** <what happens once this is deployed>

### Context

- <ticket links, as the project's `docs/agents/pr.md` says; else the ticket's link>
- <designs, Claude artifacts, docs, incidents, related PRs>

### Rollout

<flags, migrations, backfills, config or secrets, deploy order; or "None">

## Evidence

### Tests

| Behaviour | Test |
| --- | --- |
| <behaviour> | `path/to/spec` › test name |

Ran:

```
<the test command you ran>
```

### Screenshots

<before and after, request and response, log lines or query results>

### How to try it

<steps to try it locally, with the data to use>
````

When the repo has its own PR template (`.github/PULL_REQUEST_TEMPLATE.md`), follow it where it differs. The body never carries the dev loop's state or review (see **Status comment**).

## Title

`type(scope[, scope]): summary`, the same in every repo. Squash-merge repos turn the PR title into the commit on main and the changelog, so write it as the commit message. Derive it from the diff, never from the ticket title (a PR ticket's may start with `PR:`).

- **type** (required), the one that matches the change, not `feat` by default:
  - `feat`: a new feature
  - `fix`: a bug fix
  - `refactor`: a change that neither fixes a bug nor adds a feature
  - `build`: the build system or process
  - `ci`: CI configuration
  - `test`: adding or fixing tests
  - `docs`: documentation only
  - `chore`: other changes that do not affect the meaning of the code (whitespace, formatting, typos, comment edits)
  - `style`: formatting only (not in the Adobe guide; kept for projects that use it)
  - `localize`: translations and localisation
  - `bump`: raising a dependency's version
  - `revert`: undoing an earlier commit
- **scope** (optional), the service, app or package the diff touches, lowercase, with no space before the parenthesis. Several go comma and space separated, in no fixed order (`adminapp, booking`). Never a ticket id. A change with no single service may drop the scope (`ci: ...`).
- **summary**: concise, starts lowercase, no trailing full stop. Say what changes for the user or the system, not which files changed.
- No ticket id in the title: ticket links live in the body's Context.

Examples:

- `feat(api, admin): workflow filter on sent messages`
- `fix(billing): round invoice totals half up`
- `refactor(admin): move practice settings into their own concern`

Scopes: the package or area the diff touches, named as the repo names it. A project that has fixed scopes lists them in `docs/agents/pr.md`.

Format and types follow Adobe's [Pull Request Naming Guide](https://github.com/adobe/react-spectrum/wiki/Pull-Request-Naming-Guide) (last edited 30 Sep 2024; the guide says it is subject to change). The lowercase summary and the ban on ticket ids are our own.

## Checklist

Each item names the rule to check against: use it as a hint and fix the change before opening the PR. Tick an item only after checking it. When it does not apply, tick it and say why after a colon ("no app code changed", "no package touched", "none"). If one fails, fix the change or say in the PR why it does not apply.

## Runtime behaviour

What a user, a caller or the system does differently once this is deployed, not how the code is structured (the diff shows that).

- Name the surface: endpoint (method and path), page, job, Element, event, migration.
- Say who gets it: everyone, behind a flag, one practice group, internal only.
- Mention anything a reviewer might think changes but does not.

**Context** links the ticket and anything else a reviewer needs (the project's `docs/agents/pr.md` says how, when it has one). **Rollout** is `None` when it ships as it is.

## Evidence

- **Tests**: one row per behaviour above, the exact spec and test name, then the commands run. Say what is not covered and why. A PR with no tests says why ("No tests: this PR changes only the Markdown template").
- **Screenshots**: UI before and after; API a request and its response; jobs and data log lines or query results. Remove the section when nothing is visible.
- **How to try it**: steps to try it locally, with the data to use.

## Status comment

In the dev loop the PR body stays for people: Checklist, Runtime behaviour, Evidence, and never loop state, rounds, findings or questions. The loop's running text lives in ONE **status comment**, a conversation comment on the PR that starts with the marker (`agentMarker` from `$DL config`, `🤖 dev-loop` by default), so people can ignore it and the Feedback pass never mistakes it for a person's. Only the `dev-loop` dispatcher writes it, creating it when the PR is opened, handed off or first reviewed (whichever comes first) and editing it in place afterwards. Omit it on a PR outside the loop. The loop keeps its own state in the PR ticket's `state.json`, never here.

Template (the marker first, then ` · status`):

````markdown
🤖 dev-loop · status

Kept up to date by the dev loop; you can ignore it.

**Fix rounds used:** <n> (0 means none were needed)

**Latest review:** <PASS | FAIL | pending> at `<short sha>`

**Open findings:**
- [ID] <blocking finding of the latest FAIL>
- None

**Nits left:**
- [ID] <nit>

**Open questions:**
- <the question, while the PR ticket is at `needs-human`>

**Answer:**
> <the person's reply, until the fix carrying it has come back>
````

Keep it short and plain; leave out a field with nothing to say (**Open findings** says `- None` instead). **Open findings** are the blocking findings of the latest FAIL, one `- [ID] text` bullet each; a fix dispatched without findings in hand is briefed from this list.
