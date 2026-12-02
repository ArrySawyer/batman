# Shared by safe-jest and safe-vitest; sourced, not run.

WRAPPER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# run_tool <tool> <workers> <retry hint> <args...>: runs `<tool> <args...>` through safe-run, worded for the tool. The command is
# $SAFE_<TOOL>_CMD, else the package manager's own command for the tool, found by the lock file in the current directory or a
# parent (yarn.lock, pnpm-lock.yaml), else npx --no-install.
run_tool() {
  local tool="$1" workers="$2" hint="$3" var="SAFE_${1^^}_CMD" dir="$PWD" runner; shift 3
  if [ -n "${!var:-}" ]; then
    read -ra runner <<< "${!var}"
  else
    runner=(npx --no-install "$tool")
    while :; do
      if [ -e "$dir/yarn.lock" ]; then runner=(yarn "$tool"); break; fi
      if [ -e "$dir/pnpm-lock.yaml" ]; then runner=(pnpm exec "$tool"); break; fi
      [ "$dir" = "/" ] && break
      dir="$(dirname "$dir")"
    done
  fi
  export SAFE_RUN_WORKERS="$workers" SAFE_RUN_LABEL="safe-$tool" SAFE_RUN_KIND=test SAFE_RUN_RETRY_HINT="$hint"
  exec "$WRAPPER_DIR/safe-run" -- "${runner[@]}" "$@"
}
