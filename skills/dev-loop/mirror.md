# Mirror

A project may keep a second, one-way view of its tickets (`tracker-operations.md` in the `setup-agent-workflow` skill, **Mirror**). Read `docs/agents/issue-tracker.md` once per run: its `## Mirror` section names the mirror skill (`Mirror: <skill>`). No section, or `Mirror: none`: skip every mirror step.

Otherwise read that skill and run its **sync** for this feature folder:

- **Before the first tick** ([start.md](start.md), **Set up** step 3): it must succeed. It can replace PR tickets' `Branch:` lines, so snapshot only afterwards.
- **After a tick** that opened a PR or changed a ticket's status ([decisions.md](decisions.md), apply step 7): sync again, with the PR URLs. A failure here does not stop the loop: sync again after the next tick that changes something, and say in the final message ([messages.md](messages.md), **Final message**) when one still fails.

A mirror may replace a PR ticket's branch before any work starts; from then on it never changes.

The mirror shows the files elsewhere and decides nothing; the loop never reads anything back from it.
