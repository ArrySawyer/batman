#!/usr/bin/env bash
# Tests for link-skills.sh. Everything happens under a throwaway $HOME in $TMPDIR; the real one is never touched.
# Usage: bin/test-link-skills.sh

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SCRIPT="$HERE/link-skills.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/link-skills-test.XXXXXX")" || exit 1
trap 'rm -rf "$WORK"' EXIT

PASS=0; FAIL=0
ok()   { PASS=$((PASS + 1)); echo "PASS  $1"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL  $1"; [ -n "${2:-}" ] && echo "      $2"; }
check() { if [ "$2" -eq 0 ]; then ok "$1"; else fail "$1" "${3:-}"; fi; }

skill() { mkdir -p "$1/$2" && echo "---" > "$1/$2/SKILL.md"; }
run() { HOME="$H" "$SCRIPT" "$@"; }
resolves_to() { [ "$(cd "$1" 2>/dev/null && pwd -P)" = "$(cd "$2" && pwd -P)" ]; }
dangling() { local l n=0; for l in "$H"/.agents/skills/* "$H"/.claude/skills/*; do [ -L "$l" ] && [ ! -e "$l" ] && n=$((n + 1)); done; echo "$n"; }

CORE="$WORK/core/skills"; HERO="$WORK/hero/.agents/skills"
skill "$CORE" dev-loop; skill "$CORE" tdd; skill "$CORE" pr
skill "$HERO" mirror; skill "$HERO" retro; skill "$HERO" pr   # pr is in both: the overlay (first dir) wins

# 1. fresh home
H="$WORK/h1"; mkdir -p "$H"
out="$(run "$HERO" "$CORE")"
for n in dev-loop tdd mirror retro; do
  src="$CORE/$n"; [ -d "$HERO/$n" ] && src="$HERO/$n"
  resolves_to "$H/.claude/skills/$n" "$src"; check "fresh: ~/.claude/skills/$n links to its source" $?
  resolves_to "$H/.agents/skills/$n" "$src"; check "fresh: ~/.agents/skills/$n links to its source" $?
done
resolves_to "$H/.claude/skills/pr" "$HERO/pr"; check "fresh: on a name clash the first dir wins" $?
[ -d "$H/.agents/skills" ] && [ ! -L "$H/.agents/skills" ]; check "fresh: ~/.agents/skills is a real folder" $?
out2="$(run "$HERO" "$CORE")"; [ -z "$out2" ]; check "fresh: a second run changes nothing and prints nothing" $? "$out2"

# 2. existing home in the old layout: one link to a repo's skills folder, claude links through it and straight to it
OLD="$WORK/old/.agents/skills"; skill "$OLD" dev-loop; skill "$OLD" tdd; skill "$OLD" pr; skill "$OLD" mirror; skill "$OLD" retro; skill "$OLD" gone
H="$WORK/h2"; mkdir -p "$H/.agents" "$H/.claude/skills/.trash"
ln -s "$OLD" "$H/.agents/skills"
for n in dev-loop tdd pr retro gone; do ln -s "$H/.agents/skills/$n" "$H/.claude/skills/$n"; done
ln -s "$OLD/mirror" "$H/.claude/skills/mirror"
ln -s "$WORK/elsewhere" "$H/.claude/skills/mine"; mkdir -p "$WORK/elsewhere"
mkdir -p "$H/.claude/skills/synced"
rm -rf "$OLD/dev-loop" "$OLD/tdd" "$OLD/pr" "$OLD/gone"   # the generic skills moved out; one skill was deleted
[ "$(dangling)" -gt 0 ]; check "existing: the old layout has dangling links before the run" $?
out="$(run "$HERO" "$CORE")"
[ "$(dangling)" -eq 0 ]; check "existing: nothing is left dangling" $? "$(ls -l "$H/.claude/skills")"
[ -d "$H/.agents/skills" ] && [ ! -L "$H/.agents/skills" ]; check "existing: ~/.agents/skills became a real folder" $?
for n in dev-loop tdd; do resolves_to "$H/.claude/skills/$n" "$CORE/$n"; check "existing: $n now resolves into the core" $?; done
resolves_to "$H/.claude/skills/mirror" "$HERO/mirror"; check "existing: a link into the old path is repointed to the overlay" $?
resolves_to "$H/.claude/skills/retro" "$HERO/retro"; check "existing: a link through the old ~/.agents/skills is repointed" $?
[ ! -e "$H/.claude/skills/gone" ] && [ ! -L "$H/.claude/skills/gone" ]; check "existing: the link to a deleted skill is removed" $?
[ "$(readlink "$H/.claude/skills/mine")" = "$WORK/elsewhere" ]; check "existing: a working link to somewhere unrelated is left alone" $?
[ -d "$H/.claude/skills/synced" ] && [ -d "$H/.claude/skills/.trash" ]; check "existing: real folders are left alone" $?
out2="$(run "$HERO" "$CORE")"; [ -z "$out2" ]; check "existing: a second run prints nothing" $? "$out2"

# 3. stale only: no old folder, dangling managed links
H="$WORK/h3"; mkdir -p "$H/.claude/skills"
ln -s "$WORK/deleted/.agents/skills/tdd" "$H/.claude/skills/tdd"
ln -s "$WORK/deleted/.agents/skills/nothing" "$H/.claude/skills/nothing"
ln -s "$WORK/deleted/other/tdd" "$H/.claude/skills/tdd-mine"
run "$HERO" "$CORE" >/dev/null
resolves_to "$H/.claude/skills/tdd" "$CORE/tdd"; check "stale: a dangling managed link is repointed" $?
[ ! -L "$H/.claude/skills/nothing" ]; check "stale: a dangling managed link to a skill nobody has is removed" $?
[ -L "$H/.claude/skills/tdd-mine" ]; check "stale: a dangling link we do not manage is left alone" $?

# 4. a missing dir (the overlay without its core) is skipped, the rest still links
H="$WORK/h4"; mkdir -p "$H"
run "$HERO" "$WORK/not-there" >/dev/null
resolves_to "$H/.claude/skills/mirror" "$HERO/mirror"; check "missing dir: the dirs that exist still link" $?
[ ! -e "$H/.claude/skills/dev-loop" ]; check "missing dir: no link for what is not there" $?

# 5. default: no argument links this repo's own skills
H="$WORK/h5"; mkdir -p "$H"
run >/dev/null
[ -e "$H/.claude/skills/dev-loop/SKILL.md" ]; check "default: no argument links the repo's own skills" $?

echo; echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
