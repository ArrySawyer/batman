---
name: code-review
description: "Review the changes since a fixed point (commit, branch, tag, or merge-base) in six stages: Standards (repo rules, smells and consistency with neighbouring code), Spec (does the code match what the originating issue/spec asked for?), Best practices (idiomatic use of the language, framework and libraries, each finding cited), Production (will it run safely where it is deployed?), Overall (is the change right as a whole?), then a Validation pass that tries to disprove every finding. Runs the five reviews in parallel sub-agents and reports them side by side. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to \"review since X\"."
---

Six-stage review of the diff between `HEAD` and a fixed point the user supplies:

- **Standards**: does the code conform to this repo's documented coding standards, avoid the baseline smells, and stay consistent with the code around it?
- **Spec**: does the code faithfully implement the originating issue / spec?
- **Best practices**: does the code use the language, framework and libraries idiomatically and currently, as their docs say?
- **Production**: will the change run safely where it is deployed: secrets, inherited behaviour, unbounded work, and rollout steps that match how the app is hosted?
- **Overall**: is the change right as a whole: bugs, a wrong approach, missing tests, anything that falls between the other four?
- **Validation pass**: not a reviewer. A separate agent tries to disprove every finding the five reviewers raised; refuted findings are dropped.

The five reviewers run as **parallel sub-agents** so they don't pollute each other's context, then the validation pass runs, then this skill aggregates what survives.

The issue tracker should have been provided to you. If not, read `AGENTS.md` and `docs/agents/` at the project root.

**Run as a subagent** (e.g. by the `dev-loop` dispatcher), there is no user to ask: wherever this skill says to ask the user, stop and return `{blocked: true, question}` instead, and never comment on, reply to, or resolve PR threads yourself (the `dev-loop` reviewer posts the findings from your text).

## Process

### 1. Pin the fixed point

Whatever the user said is the fixed point (a commit SHA, branch name, tag, `main`, `HEAD~5`, etc.). If they didn't specify one, ask for it (as a subagent: return it as a blocked question).

Capture the diff command once: `git diff <fixed-point>...HEAD` (three-dot, so the comparison is against the merge-base). Also note the list of commits via `git log <fixed-point>..HEAD --oneline`.

Before going further, confirm the fixed point resolves (`git rev-parse <fixed-point>`) and the diff is non-empty. A bad ref or empty diff should fail here, not inside five parallel sub-agents.

### 2. Identify the spec source

Look for the originating spec, in this order:

1. Issue references in the commit messages (`#123`, `Closes #45`, GitLab `!67`, etc.), fetched via the workflow in the tracker doc.
2. A path the user passed as an argument.
3. A spec file under `docs/`, `specs/`, or `.scratch/` matching the branch name or feature.
4. If nothing is found, ask the user where the spec is (as a subagent: return it as a blocked question). If they say there isn't one, the **Spec** sub-agent will skip and report "no spec available".

### 3. Identify the standards sources

Search the repo for every file that documents how code should be written. When `CODING_STANDARDS.md` or `CONTRIBUTING.md` exists, it must be on the list. The Best practices reviewer uses the same list.

On top of whatever the repo documents, the Standards axis always carries the **smell baseline** below: a fixed set of Fowler code smells (_Refactoring_, ch.3) that applies even when a repo documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation. Like any standard here, skip anything tooling already enforces.

Each smell reads *what it is* → *how to fix*; match it against the diff:

- **Mysterious Name**: a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code**: the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy**: a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps**: the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches**: the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery**: one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change**: one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality**: abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest**: a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

The Standards axis also checks **consistency with existing code**: the sub-agent opens sibling files in the same module or directory as each changed file and flags where the change departs from their conventions (naming, structure, error handling, test style, reuse of existing helpers). A departure is a judgement call like a smell, and a documented repo standard overrides it.

### 4. Spawn the five reviewers in parallel

**Models.** Start the Standards, Spec, Best practices and Production sub-agents on the `specialist` provider and model, and the Overall and validation sub-agents on the `reviewer` one: as the caller names them, else from `$BATMAN_HOME/dev-loop/config.json` (default `~/code/batman/dev-loop/config.json`). If your agent tool cannot start one on its model, say so in the report (as a subagent: return it as a blocked question).

Issue the five sub-agent calls together, in the foreground, and collect the reports they return. Sub-agents report findings only: each brief ends "Report findings only: no verdict, no PASS or FAIL, and no line starting with `VERDICT:`." Each brief also asks for every finding to carry its axis ID (`STD-n`, `SPEC-n`, `BP-n`, `PROD-n`, `OVR-n`), a `file:line`, the quoted evidence, and an `Effect:` line: what a user, a caller or an operator would see go wrong because of it, or `Effect: none` when nothing would. The verdict classes a finding by that effect, never by its axis (step 7). Each brief here, and the validator's in step 5, also carries the test-run rule: "Run any test or other heavy command through the wrappers in `$BATMAN_HOME/bin` (default `~/code/batman/bin`), from the package's directory: `safe-jest` for jest, `safe-vitest` for vitest, `safe-run -- <command...>` for anything else heavy, never the tool, `yarn test` or `npm test` directly, unless the project's docs say the wrapper does not work there. Exit 75 (waited too long for its turn), 137, 143 or 134 (probably over the memory limit) is not a test failure." If your agent tool supports sub-agents, run them that way; otherwise do the five reviews yourself in sequence, using the same five prompts as your brief and keeping each review's findings separate.

**Standards sub-agent prompt** should include:

- The full diff command and commit list.
- The list of standards-source files you found in step 3, **plus the smell baseline from step 3** pasted in full (the sub-agent has no other access to it).
- The consistency check from step 3, pasted in full.
- The brief: "Report, per file/hunk where relevant, (a) every place the diff violates a documented standard: cite the standard (file + the rule); (b) any baseline smell you spot: name it and quote the hunk; and (c) every place the change departs from the conventions of the sibling files you opened in the same module or directory: name the sibling file and the convention. Check every NEW comment in the diff against the sibling code and the repo's `code-comments` skill (if it has one), and report as a nit one that the siblings do not have, restates the code, carries an example in brackets, or spans more than one line without need; never ask for a comment that no repo skill requires. Distinguish hard violations from judgement calls: documented-standard breaches can be hard, but baseline smells and consistency departures are always judgement calls, and a documented repo standard overrides both. Skip anything tooling enforces. Under 400 words."

**Spec sub-agent prompt** should include:

- The diff command and commit list.
- The path or fetched contents of the spec.
- The brief: "Report: (a) requirements the spec asked for that are missing or partial; (b) behaviour in the diff that wasn't asked for (scope creep); (c) requirements that look implemented but where the implementation looks wrong; (d) every spec line that leaves something to settle later ('to be confirmed', 'decided during the build', an entry under To Confirm) which neither the diff nor the PR description settles; (e) when the spec asks to move, port or copy existing behaviour: list each behaviour the diff carries over from the old code, and report every one that would be a defect in newly written code (a wrong result, a missing limit, an unchecked input, a record shown that should be hidden). Matching the old code is never a reason to leave a finding out: say that it matches, and report it. Quote the spec line for each finding. Under 500 words."

**Best practices sub-agent prompt** should include:

- The diff command and commit list.
- The list of standards-source files from step 3.
- The brief: "Check that the diff uses the language, framework and libraries idiomatically and currently (deprecated or removed APIs, misuse of an API, a documented better way to do the same thing). Every finding MUST quote either a rule in the repo's docs (file + the rule) or a passage from the official documentation of the library or framework (the passage and its URL or doc section); a finding with no citation is dropped, so do not report it. Do not duplicate Standards findings: the Standards reviewer owns the repo's rules and consistency with sibling code. Skip anything tooling enforces. Under 400 words."

**Production sub-agent prompt** should include:

- The diff command and commit list.
- The PR description, when there is one, and the spec's rollout or configuration notes.
- The files that say how the app is deployed and configured (deploy manifests, service descriptors, environment templates, error-tracker and logging config), found by searching the repo.
- The brief: "Check how the change behaves once deployed. Report: (a) secrets or personal data that can reach logs, error reports or responses, such as a new header, parameter or environment variable the logging and error-tracking config does not scrub; (b) behaviour the new code inherits from a base class, middleware or shared config and should not have, or lacks and needs (authentication, timeouts, sessions, rate limits): open the parent and name what it adds; (c) work with no bound: a query, list, loop or payload whose size a caller controls, with no default, maximum or page size; (d) input a caller can send that raises an unhandled error; (e) rollout steps, in the PR description or the spec, that do not match how the app is deployed and configured in the files you read, or a new setting that is not declared where the repo declares its other settings; (f) two code paths that answer the same question with different rules, so their results can disagree. Open the files you cite: every finding quotes the line it rests on. Do not repeat Standards or Best practices findings. Under 500 words."

**Overall sub-agent prompt** should include:

- The diff command and commit list.
- The PR description, when there is one, and the path or fetched contents of the spec, when there is one.
- The brief: "Review the change as a whole, with no checklist and no single angle. Read the diff and the code around it, including the callers of what changed. Report what you would stop a merge or leave a comment for: logic errors and edge cases, state or ordering mistakes, behaviour elsewhere that the change breaks, an approach that does not solve the problem or has a much simpler alternative, and behaviour that no test covers. Other reviewers check repo standards, the spec, library usage and deployment separately; report what you find even where it may overlap theirs. Open the files you cite: every finding quotes the line it rests on. Under 500 words."

If the spec is missing, skip the Spec sub-agent and note this in the final report.

### 5. Validate

Skip this step when the reviewers raised no findings. Otherwise, once the five reports are back, start one separate **validation** sub-agent. It is not a reviewer and must not invent findings. Its prompt includes:

- The diff command and commit list.
- Every candidate finding in full: ID, `file:line`, text, and the evidence or citation the reviewer gave. Include previous findings that persist.
- The brief: "Try to DISPROVE each finding. Read the cited code, check the claim is true, check it is not already handled elsewhere (callers, tests, config, a sibling file), and run it if that is cheap. Return one line per finding ID: `CONFIRMED` (you checked and it holds), `PLAUSIBLE` (you could not disprove it but could not fully confirm it), or `REFUTED` (the claim is false or already handled), with one sentence of evidence. Do not add findings, change IDs, or reword a finding. Report findings only: no verdict, no PASS or FAIL, and no line starting with `VERDICT:`."

`REFUTED` findings are dropped: they appear nowhere in the report or the verdict. Only `CONFIRMED` and `PLAUSIBLE` findings go on. If your agent tool does not support sub-agents, do this pass yourself after the five reviews, as a deliberate attempt to prove each finding wrong.

### 6. Aggregate

Present the five reports under `## Standards`, `## Spec`, `## Best practices`, `## Production` and `## Overall` headings, verbatim or lightly cleaned, keeping only the findings that survived step 5 (mark each `CONFIRMED` or `PLAUSIBLE`) and each finding's `Effect:` line. If a report contains a verdict or a `VERDICT:` line anyway, drop that line: the whole review has exactly one `VERDICT:` line, in the closing block, or the dev loop rejects it. Do **not** merge or rerank findings, because the axes are deliberately separate (see _Why separate axes_). The one exception: drop an Overall finding that reports the same defect as a surviving finding on another axis, so it is raised once.

Follow them with a one-line summary: total findings per axis, how many the validation pass refuted, and the worst issue _within each axis_ (if any). Don't pick a single winner across axes: that's the reranking the separation exists to prevent.

A review may also say what it checked and found sound. Each such claim names the `file:line` it was checked against, or the command that was run and its result; a claim with neither is left out. Never write that something holds because an earlier review said so.

Then close with the verdict (step 7).

### 7. Verdict

Every review ends with this block, and nothing after it. It holds the review's only `VERDICT:` line. Use `-` bullets only: no numbered lists, prose, or extra headings inside or after the lists, or the dev loop rejects the review:

```text
VERDICT: PASS|FAIL

Blocking:
- [SPEC-1] <file:line>: <what is wrong and why it blocks>

Nits:
- [STD-2] <file:line>: <suggestion>
- [BP-1] <file:line>: <suggestion> (<doc URL or repo rule>)
```

- **Class each finding by its effect, not by its axis.** A finding is **Blocking** when its `Effect:` line names something a user, a caller or an operator would see go wrong: a wrong, stale or inconsistent result; an error or crash on input that can be sent; data or a secret shown, logged or returned where it should not be; a rollout that would fail as written; a spec mismatch (missing, partial, wrong or unrequested behaviour); a spec item left unsettled; failing tests or CI. It is Blocking whichever reviewer raised it and whatever it was raised as: a duplication smell whose two copies give different answers is Blocking, because of the different answers.
- A finding with `Effect: none` is a **Nit**: naming, layout, comments, duplication that cannot change a result, test style. "The old code did the same" and "it cannot happen with today's data" do not make an effect a Nit; say so in the finding and keep it Blocking, so a person can decide to accept it.
- Classifying a finding is not reranking it: each stays under its axis above.
- `PASS` exactly when Blocking is empty. Write `- None` for an empty list; both lists are always present.
- Only findings the validation pass left `CONFIRMED` or `PLAUSIBLE` appear.
- IDs are `STD-n` for the Standards axis, `SPEC-n` for the Spec axis, `BP-n` for the Best practices axis and `PROD-n` for the Production axis and `OVR-n` for the Overall axis. When given a previous review's findings, a finding that persists keeps its ID; new findings take the next unused number.

## Why separate axes

A change can pass one axis and fail another:

- Code that follows every standard but implements the wrong thing → **Standards pass, Spec fail.**
- Code that does exactly what the issue asked but breaks the project's conventions → **Spec pass, Standards fail.**
- Code that follows the repo's rules but uses a library against its own docs → **Standards pass, Best practices fail.**
- Code that is correct on a developer's machine but leaks a key into the error tracker, or ships with rollout steps for the wrong host → **the first three pass, Production fail.**
- Code that passes all four checklists but has an off-by-one in its own logic → **the first four pass, Overall fail.**

Reporting them separately stops one axis from masking another. The validation pass sits outside the axes: reviewers are tuned to find problems, so a second agent that only tries to refute them keeps false positives out of the verdict.
