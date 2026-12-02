#!/usr/bin/env bash
# Make skills available to every agent session by linking each one, per skill, into the user-level skill folders:
#   ~/.agents/skills/<name>  -> <skills dir>/<name>   (Codex, Cursor, Gemini)
#   ~/.claude/skills/<name>  -> <skills dir>/<name>   (Claude Code)
#
# Usage: link-skills.sh [SKILLS_DIR ...]      (default: this repo's skills/)
#
# A project overlay passes its own skills dir first, then the core's, so on a name clash the first one wins.
#
# Idempotent. Per skill (a folder with a SKILL.md):
#   - missing link: made.
#   - link already right: untouched.
#   - link we manage that points elsewhere (the old layout: a path ending /.agents/skills/<name>, or through
#     ~/.agents/skills) or dangles: repointed.
#   - link to somewhere else that works, or a real file or folder: left alone, reported.
# After linking, a managed link whose skill no longer exists in any dir is removed, so nothing is left dangling.
# ~/.agents/skills used to be one link to a repo's .agents/skills folder. It becomes a real folder of per-skill links.
#
# Prints one line per change, nothing otherwise. Always exits 0. $HOME can be overridden (tests do).

[ -n "$HOME" ] || exit 0
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)" || exit 0
CORE="$(cd "$HERE/.." && pwd -P)"

# The checkout a worktree belongs to, so a throwaway worktree is never what the links point at.
main_checkout() {
  local dir="$1" common
  common="$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || { echo "$dir"; return; }
  case "$common" in */.git) echo "${common%/.git}" ;; *) echo "$dir" ;; esac
}

if [ "$#" -eq 0 ]; then set -- "$(main_checkout "$CORE")/skills"; fi

dirs=()
for d in "$@"; do
  [ -d "$d" ] && dirs+=("$(cd "$d" && pwd -P)")
done
[ "${#dirs[@]}" -gt 0 ] || exit 0

AGENTS="$HOME/.agents/skills"
CLAUDE="$HOME/.claude/skills"

# managed <link target text> <name>: true when we made, or would have made, a link like this.
managed() {
  case "$1" in
    */.agents/skills/"$2"|"$HOME/.agents/skills/$2"|*/.agents/skills) return 0 ;;
  esac
  local d
  for d in "${dirs[@]}"; do
    case "$1" in "$d"/*) return 0 ;; esac
  done
  return 1
}

# The first dir that holds the skill wins. (No associative arrays: macOS ships bash 3.2.)
src_of() { # src_of <name>: the folder to link for a skill, or nothing
  local d
  for d in "${dirs[@]}"; do
    [ -f "$d/$1/SKILL.md" ] && { echo "$d/$1"; return; }
  done
}
NAMES=()
for d in "${dirs[@]}"; do
  for s in "$d"/*/; do
    [ -f "$s/SKILL.md" ] || continue
    name="$(basename "$s")"
    case " ${NAMES[*]} " in *" $name "*) ;; *) NAMES+=("$name") ;; esac
  done
done

# The old single link to a repo's skills folder becomes a real folder.
if [ -L "$AGENTS" ]; then
  case "$(readlink "$AGENTS")" in
    */.agents/skills) rm -f "$AGENTS" && echo "replaced the ~/.agents/skills link with a folder of per-skill links" ;;
  esac
fi

place() { # place <folder> <label> <name> <target>
  local folder="$1" label="$2" name="$3" target="$4" link cur
  link="$folder/$name"
  if [ -L "$link" ]; then
    cur="$(readlink "$link")"
    [ "$cur" = "$target" ] && return
    if [ ! -e "$link" ] || managed "$cur" "$name"; then
      ln -sfn "$target" "$link" && echo "repointed $label/$name"
    else
      echo "left $label/$name alone (links to $cur)"
    fi
  elif [ -e "$link" ]; then
    echo "left $label/$name alone (not a link)"
  else
    ln -s "$target" "$link" && echo "linked $label/$name"
  fi
}

prune() { # prune <folder> <label>: drop managed links to skills that are gone
  local folder="$1" label="$2" link name cur
  for link in "$folder"/*; do
    [ -L "$link" ] || continue
    name="$(basename "$link")"
    [ -n "$(src_of "$name")" ] && continue
    cur="$(readlink "$link")"
    if [ ! -e "$link" ] && managed "$cur" "$name"; then
      rm -f "$link" && echo "removed $label/$name (its skill is gone)"
    fi
  done
}

if [ ! -L "$AGENTS" ]; then
  mkdir -p "$AGENTS" 2>/dev/null && {
    for name in "${NAMES[@]}"; do place "$AGENTS" "~/.agents/skills" "$name" "$(src_of "$name")"; done
    prune "$AGENTS" "~/.agents/skills"
  }
fi
mkdir -p "$CLAUDE" 2>/dev/null && {
  for name in "${NAMES[@]}"; do place "$CLAUDE" "~/.claude/skills" "$name" "$(src_of "$name")"; done
  prune "$CLAUDE" "~/.claude/skills"
}
exit 0
