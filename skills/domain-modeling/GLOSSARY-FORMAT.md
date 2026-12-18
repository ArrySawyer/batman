# GLOSSARY.md Format

## Structure

```md
# {Context Name}

{One or two sentence description of what this context is and why it exists.}

## Language

**Order**:
{A one or two sentence description of the term}
_Avoid_: Purchase, transaction

**Invoice**:
A request for payment sent to a customer after delivery.
_Avoid_: Bill, payment request

**Customer**:
A person or organization that places orders.
_Avoid_: Client, buyer, account
```

## Rules

- **Be opinionated.** When multiple words exist for the same concept, pick the best one and list the others under `_Avoid_`.
- **Keep definitions tight.** One or two sentences max. Define what it IS, not what it does.
- **Only include terms specific to this project's context.** General programming concepts (timeouts, error types, utility patterns) don't belong even if the project uses them extensively. Before adding a term, ask: is this a concept unique to this context, or a general programming concept? Only the former belongs.
- **Group terms under subheadings** when natural clusters emerge. If all terms belong to a single cohesive area, a flat list is fine.

## Repo glossaries and the map

A single repo needs only its own `GLOSSARY.md` (by default `docs/domain/GLOSSARY.md`). A workspace of several repos can add a map; its `docs/agents/domain.md` says where both live (see [SKILL.md](./SKILL.md)). The paths below are one such layout, under `docs/domain/` at the workspace root.

**Per repo:** `docs/domain/<repo>/GLOSSARY.md` holds the terms specific to that repo, in the format above.

**Across repos:** `docs/domain/GLOSSARY-MAP.md` links to each repo's glossary, defines the terms that mean the same thing in more than one repo, and says how the repos relate:

```md
# Glossary Map

## Repos

- [Ordering](./ordering/GLOSSARY.md): receives and tracks customer orders
- [Billing](./billing/GLOSSARY.md): generates invoices and processes payments

## Shared terms

**Customer**:
A person or organization that places orders.
_Avoid_: Client, buyer, account

## Relationships

- **Ordering → Billing**: Ordering emits `OrderPlaced` events; Billing consumes them to generate invoices
```

Where to read and write:

- Read `GLOSSARY-MAP.md` first, if it exists, for shared terms and the list of repo glossaries
- Then read `docs/domain/<repo>/GLOSSARY.md` for the repo you're working in
- A term used by one repo goes in that repo's glossary; a term shared across repos goes under the map's shared terms, and repo glossaries link to it rather than redefining it
- If the repo has no glossary yet, create `docs/domain/<repo>/GLOSSARY.md` lazily when the first term is resolved, and add it to the map's repo list

When the topic spans repos and it's unclear which one owns a term, ask.
