---
name: grill-with-docs
description: A relentless interview to sharpen a plan or design, which also writes the project's glossary and decision records (ADRs) as it goes, then offers to build the feature in one go. Use when the user types `/grill-with-docs`.
disable-model-invocation: true
---

Use the `grilling` skill and the `domain-modeling` skill together: grill the plan, and capture terms and decisions in the docs the moment they are settled. `domain-modeling` says where the docs go.

When the user confirms the shared understanding, ask once for the go-ahead: "Go ahead and build it?" (spec, tickets, then the dev loop). On yes, read and follow the `to-feature` skill's `SKILL.md`. On no, stop: the user can run `to-spec`, `to-tickets` or `to-feature` later.
