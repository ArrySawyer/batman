# Worktrees

Read this when a decision carries `removeWorktree`, `keepWorktree` or `recreateWorktree`.

A worktree lives only while the loop works on it. A build ticket's (`<root>/.wt/<repo>-<branch, with / written as ->`, on its branch) is created by its builder and removed once it is built. A PR ticket's (`<root>/.wt/<repo>-<branch, with / written as ->`, on the PR branch) is created by the builder of a PR ticket built directly or recreated for the first review, removed at hand-off, and recreated when a later action needs it. Branches and PRs stay on GitHub. The CLI decides (README, **Worktree lifecycle**); you run the git. `<repo>` below is the nested repo's main checkout, `<root>/<decision.removeWorktree.repo>` (or `recreateWorktree.repo`). Never pass `--force` or `-f`, never `git branch -D`, and never touch a worktree the decision did not name.

**Remove** (`removeWorktree`, after everything else for that decision is applied):

1. Re-check just before removing: `git -C <path> status --porcelain` prints nothing, `git -C <path> rev-parse HEAD` is still the PR head (for a build ticket: the `built` commit in its `builds` entry), and `git -C <path> branch --show-current` is still `<branch>`. If any changed, stop and treat it as kept.
2. `git -C <repo> worktree remove <path>`.
3. `git -C <repo> fetch origin <branch>`, `git -C <repo> branch --set-upstream-to=origin/<branch> <branch>`, then `git -C <repo> branch -d <branch>` (with the upstream at the pushed head, `-d` deletes it without forcing).

If a check fails or git refuses at any step, stop there and leave what is left. **Kept** (`keepWorktree`, or a refusal): leave it and retry on the next tick, which returns the same action while the worktree is still there; this is not for a person's thread. A local branch left after its worktree is gone is not retried (the CLI only acts on a worktree that exists). Gitignored files are lost on removal; that is accepted.

**Recreate** (`recreateWorktree`, before dispatching the sub-agent):

1. `git -C <repo> worktree prune`, then `git -C <repo> fetch origin <branch>`.
2. If the local branch exists (`git -C <repo> rev-parse --verify --quiet refs/heads/<branch>`): `git -C <repo> worktree add <path> <branch>`, then `git -C <path> merge --ff-only origin/<branch>`, then `git -C <repo> branch --set-upstream-to=origin/<branch> <branch>` (a branch the builder started from `origin/<base>` still tracks the base). Otherwise: `git -C <repo> worktree add --track -b <branch> <path> origin/<branch>`.
3. Tell the sub-agent the worktree was just recreated, so it installs the repo's dependencies before running tests or builds.

If any step fails, don't dispatch. If `worktree add` succeeded but a later step failed (e.g. the fast-forward, because the local branch has commits that are not on origin), first `git -C <repo> worktree remove <path>` (no `--force`), so the next tick doesn't find a worktree that is not at the PR head; if git refuses, leave it (the CLI then asks a person rather than dispatching on it). Then ask a person (a blocker only they can clear) with the path and git's message, and leave the PR ticket for the next tick.
