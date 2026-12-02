---
name: to-feature
description: Take a grilled plan straight to a built feature in one go: `to-spec`, then `to-tickets`, then `dev-loop` (which runs in a background loop thread), all from this thread. Runs after the go-ahead at the end of `grill-with-docs`, or when the user says "to-feature".
disable-model-invocation: true
---

Run this in the feature's main thread, once the user has confirmed the shared understanding and given the go-ahead; that go-ahead is the last stop before it runs. Read and follow each skill's `SKILL.md` in the skills folder in order, without stopping between them:

1. `to-spec`: write the feature's `spec.md` from the conversation.
2. `to-tickets`: write the PR tickets and build tickets under it as local files, without waiting for a reply and without telling the user to type `/dev-loop`; this skill is that go-ahead.
3. `dev-loop`: follow its `main-thread.md`, starting the loop thread at its `start` entry point over the tickets just written.

Stop and ask the user in this thread only where those skills say to (an open decision, an unclear release order, or anything else they name). These apply to blockers and genuine decisions only; once past them, the go-ahead stays the last routine stop.
