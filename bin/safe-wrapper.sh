# Shared by safe-jest and safe-vitest; sourced, not run. HERE is the directory of the script that sources it.

# choose_runner <tool>: sets `runner` to $SAFE_<TOOL>_CMD, else to the package manager's own command for the tool, found by
# the lock file in the current directory or a parent (yarn.lock, pnpm-lock.yaml), else npx --no-install.
choose_runner() {
  local tool="$1" var="SAFE_${1^^}_CMD" dir="$PWD"
  if [ -n "${!var:-}" ]; then read -ra runner <<< "${!var}"; return; fi
  runner=(npx --no-install "$tool")
  while :; do
    if [ -e "$dir/yarn.lock" ]; then runner=(yarn "$tool"); break; fi
    if [ -e "$dir/pnpm-lock.yaml" ]; then runner=(pnpm exec "$tool"); break; fi
    [ "$dir" = "/" ] && break
    dir="$(dirname "$dir")"
  done
}

# hand_off <tool> <workers> <retry hint> <args...>: runs `runner <args...>` through safe-run, worded for the tool.
hand_off() {
  local tool="$1" workers="$2" hint="$3"; shift 3
  export SAFE_RUN_WORKERS="$workers" SAFE_RUN_LABEL="safe-$tool" SAFE_RUN_KIND=test SAFE_RUN_RETRY_HINT="$hint"
  exec "$HERE/safe-run" -- "${runner[@]}" "$@"
}
