---
name: domain-modeling
description: Build and sharpen a project's domain model. Use when discussing codebase terminology, writing or editing a GLOSSARY.md, or recording or editing an ADR.
---

# Domain Modeling

Actively build and sharpen the project's domain model as you design. This is the *active* discipline: challenging terms, inventing edge-case scenarios, and writing the glossary and decisions down the moment they crystallise. (Merely *reading* `GLOSSARY.md` for vocabulary is not this skill: that's a one-line habit any skill can do. This skill is for when you're changing the model, not just consuming it.)

## Where these files live

**Project notes first.** If the workspace root has `docs/agents/domain.md`, it says where the docs live and how to find them; follow it over the default below. The workspace root is the folder that holds the project's top-level `AGENTS.md` (in a workspace of nested repos, the outermost one).

**Default (one repo).** The docs live in the repo they describe, under `docs/domain/` at its root, and are committed with the work:

```
<repo root>/
└── docs/
    └── domain/
        ├── GLOSSARY.md
        └── adr/
            ├── 0001-slug.md
            └── 0002-slug.md
```

In a worktree, write them in the worktree, so they land on the branch with the change they describe. A repo that already commits ADRs elsewhere (such as `docs/adr/`) keeps them there: read those as existing decisions and add new ones in the same place.

**Several repos.** A workspace of several repos can keep one glossary per repo plus a map of shared terms (`GLOSSARY-MAP.md`; see [GLOSSARY-FORMAT.md](./GLOSSARY-FORMAT.md)). Its `docs/agents/domain.md` names where that tree lives and which repo is which.

Below, `<glossary>` and `<adr dir>` mean the glossary file and ADR folder for the repo you are working in, by whichever rule applies.

### Creating files

Create files lazily: only when you have something to write. If `<glossary>` doesn't exist, create it when the first term is resolved (and list it in `GLOSSARY-MAP.md` when there is one). If `<adr dir>` doesn't exist, create it when the first ADR is needed.

## During the session

### Challenge against the glossary

When the user uses a term that conflicts with the existing language in `GLOSSARY.md`, call it out immediately. "Your glossary defines 'cancellation' as X, but you seem to mean Y. Which is it?"

### Sharpen fuzzy language

When the user uses vague or overloaded terms, propose a precise canonical term. "You're saying 'account': do you mean the Customer or the User? Those are different things."

### Discuss concrete scenarios

When domain relationships are being discussed, stress-test them with specific scenarios. Invent scenarios that probe edge cases and force the user to be precise about the boundaries between concepts.

### Cross-reference with code

When the user states how something works, check whether the code agrees. If you find a contradiction, surface it: "Your code cancels entire Orders, but you just said partial cancellation is possible. Which is right?"

### Update GLOSSARY.md inline

When a term is resolved, update `<glossary>` right there (or `GLOSSARY-MAP.md` for a term shared across repos). Don't batch these up: capture them as they happen. Use the format in [GLOSSARY-FORMAT.md](./GLOSSARY-FORMAT.md).

`GLOSSARY.md` should be totally devoid of implementation details. Do not treat `GLOSSARY.md` as a spec, a scratch pad, or a repository for implementation decisions. It is a glossary and nothing else.

### Offer ADRs sparingly

Only offer to create an ADR when all three are true:

1. **Hard to reverse**: the cost of changing your mind later is meaningful
2. **Surprising without context**: a future reader will wonder "why did they do it this way?"
3. **The result of a real trade-off**: there were genuine alternatives and you picked one for specific reasons

If any of the three is missing, skip the ADR. Use the format in [ADR-FORMAT.md](./ADR-FORMAT.md).
