#!/usr/bin/env bash
# Tests for safe-jest. Everything happens in throwaway directories under $TMPDIR, with a stub jest and a stub for the
# memory-limiting command; the machine-wide lock file and the wait limit are overridden by environment variables.
# Usage: bin/test-safe-jest.sh

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SCRIPT="$HERE/safe-jest"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/safe-jest-test.XXXXXX")" || exit 1
trap 'rm -rf "$WORK"' EXIT

PASS=0; FAIL=0
ok()   { PASS=$((PASS + 1)); echo "PASS  $1"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL  $1"; [ -n "${2:-}" ] && echo "      $2"; }
check() { if [ "$2" -eq 0 ]; then ok "$1"; else fail "$1" "${3:-}"; fi; }

mkdir -p "$WORK/bin" "$WORK/proj"
# Stub jest: records its arguments (one per line) and whether it ran inside the stub scope, then behaves as told.
cat > "$WORK/bin/jest-stub" <<'STUB'
#!/usr/bin/env bash
echo "start ${STUB_LABEL:-run}" >> "$STUB_LOG"
printf '%s\n' "$@" > "$STUB_ARGS"
[ -n "${STUB_ENV:-}" ] && env | grep -E '^VITEST_[A-Z_]*=' | sort > "$STUB_ENV"
echo "scope=${STUB_IN_SCOPE:-no}" >> "$STUB_LOG"
[ -n "${STUB_SLEEP:-}" ] && sleep "$STUB_SLEEP"
[ -n "${STUB_KILL:-}" ] && kill -9 $$
echo "end ${STUB_LABEL:-run}" >> "$STUB_LOG"
exit "${STUB_EXIT:-0}"
STUB
# Stub systemd-run: logs its options, drops them, and runs the command in a marked scope. A bare probe also passes through here.
cat > "$WORK/bin/sysd-stub" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$SYSD_LOG"
while [ $# -gt 0 ]; do
  case "$1" in -p) shift 2 ;; --*) shift ;; *) break ;; esac
done
STUB_IN_SCOPE=yes exec "$@"
STUB
printf '#!/usr/bin/env bash\necho "probe broke" >&2\nexit 1\n' > "$WORK/bin/sysd-broken"
for n in yarn pnpm npx; do printf '#!/usr/bin/env bash\necho "%s $*" > "$STUB_ARGS"\n' "$n" > "$WORK/bin/$n"; done
chmod +x "$WORK"/bin/*

export STUB_LOG="$WORK/stub.log" STUB_ARGS="$WORK/args" SYSD_LOG="$WORK/sysd.log"
export SAFE_JEST_LOCK_FILE="$WORK/lock" SAFE_JEST_WAIT_SECONDS=5
export SAFE_JEST_CMD="$WORK/bin/jest-stub" SAFE_JEST_SYSTEMD_RUN="$WORK/bin/sysd-stub"
unset SAFE_JEST_WORKERS SAFE_JEST_MEMORY_MAX

reset() { rm -f "$STUB_LOG" "$STUB_ARGS" "$SYSD_LOG"; : > "$STUB_LOG"; : > "$SYSD_LOG"; }
run() { (cd "$WORK/proj" && "$SCRIPT" "$@") > "$WORK/out" 2> "$WORK/err"; echo $? > "$WORK/rc"; }
rc() { cat "$WORK/rc"; }
has_arg() { grep -qxF -- "$1" "$STUB_ARGS"; }
no_arg() { ! grep -qxF -- "$1" "$STUB_ARGS"; }
# Waits (up to 10s) until the stub log shows that run $1 started, i.e. it holds the lock.
wait_started() { local i; for i in $(seq 100); do grep -qxF "start $1" "$STUB_LOG" && return 0; sleep 0.1; done; return 1; }

# 1. arguments pass through, --ci and the default workers are added, the run is inside the memory scope
reset; run src/a.test.ts --testNamePattern "some name"
[ "$(rc)" = 0 ]; check "a clean run exits 0" $? "rc=$(rc)"
has_arg src/a.test.ts && has_arg --testNamePattern && has_arg "some name"; check "caller arguments pass through to jest" $? "$(cat "$STUB_ARGS")"
has_arg --ci; check "--ci is always added" $?
has_arg --maxWorkers=2; check "two workers by default" $?
grep -q '^scope=yes' "$STUB_LOG"; check "jest runs inside the memory-limiting command" $?
grep -q -- '--user' "$SYSD_LOG" && grep -q -- '--scope' "$SYSD_LOG" && grep -q 'MemoryMax=3G' "$SYSD_LOG" && grep -q 'MemorySwapMax=0' "$SYSD_LOG"
check "memory maximum is 3G by default and swap is zero, in a user scope" $? "$(cat "$SYSD_LOG")"
grep -q -- '-p OOMPolicy=kill' "$SYSD_LOG"; check "the scope kills the whole run when memory runs out (OOMPolicy=kill), so the exit is 137 not 143" $? "$(cat "$SYSD_LOG")"
[ ! -s "$WORK/err" ]; check "a clean run prints nothing to stderr" $? "$(cat "$WORK/err")"

# 2. watch flags are dropped
reset; run --watch --watchAll --watch=true --watchAll=false --watch-all --watch-all=true src/a.test.ts
no_arg --watch && no_arg --watchAll && no_arg --watch=true && no_arg --watchAll=false && no_arg --watch-all && no_arg --watch-all=true; check "watch and watch-all arguments are dropped" $? "$(cat "$STUB_ARGS")"
has_arg src/a.test.ts; check "other arguments next to the dropped ones stay" $?

# 3. workers: env default, caller override
reset; SAFE_JEST_WORKERS=4 run a.test.ts
has_arg --maxWorkers=4; check "SAFE_JEST_WORKERS changes the default" $?
for override in "--maxWorkers=3" "--maxWorkers 3" "--max-workers=3" "--max-workers 3" "-w 3" "-w=3" "-w3" "--runInBand" "--run-in-band" "-i"; do
  reset; run a.test.ts $override
  no_arg --maxWorkers=2; check "caller's $override wins over the default" $? "$(cat "$STUB_ARGS")"
  has_arg "${override%% *}"; check "caller's $override reaches jest" $?
done

# 3b. --ci and the worker cap come before the caller's arguments, so a caller's "--" cannot turn them into test patterns
reset; run -- a.test.ts
[ "$(head -n 3 "$STUB_ARGS" | tr '\n' ' ')" = "--ci --maxWorkers=2 -- " ] && [ "$(tail -n 1 "$STUB_ARGS")" = "a.test.ts" ]
check "--ci and the worker cap come before the caller's -- and test paths" $? "$(cat "$STUB_ARGS")"
reset; run -w 3 a.test.ts
[ "$(head -n 1 "$STUB_ARGS")" = "--ci" ] && no_arg --maxWorkers=2; check "--ci comes first even when the caller gives its own worker argument" $? "$(cat "$STUB_ARGS")"

# 4. memory limit env
reset; SAFE_JEST_MEMORY_MAX=1G run a.test.ts
grep -q 'MemoryMax=1G' "$SYSD_LOG"; check "SAFE_JEST_MEMORY_MAX changes the memory maximum" $?

# 5. the exit status is jest's: a failing test keeps its status, with no memory-kill message
reset; STUB_EXIT=1 run a.test.ts
[ "$(rc)" = 1 ] && ! grep -qi 'memory' "$WORK/err"; check "a failing test keeps exit 1 and gets no memory message" $? "rc=$(rc) $(cat "$WORK/err")"

# 6. killed run: 137 is kept, the message says memory kill and to retry with one worker, and the lock is free again
reset; STUB_KILL=1 run a.test.ts
[ "$(rc)" = 137 ]; check "a killed run keeps exit 137" $? "rc=$(rc)"
grep -qi 'killed' "$WORK/err" && grep -qi 'memory' "$WORK/err" && grep -q -- '--maxWorkers=1' "$WORK/err"
check "a killed run says it was a memory kill and to retry with --maxWorkers=1" $? "$(cat "$WORK/err")"
reset; SAFE_JEST_WAIT_SECONDS=1 run a.test.ts
[ "$(rc)" = 0 ]; check "the lock is free again after a killed run" $? "rc=$(rc) $(cat "$WORK/err")"

# 7. two runs at once take turns: the second waits for the first, then runs
reset
(cd "$WORK/proj" && STUB_LABEL=first STUB_SLEEP=1 "$SCRIPT" a.test.ts > /dev/null 2>&1) &
first=$!
wait_started first
(cd "$WORK/proj" && STUB_LABEL=second "$SCRIPT" b.test.ts > "$WORK/out2" 2> "$WORK/err2"); rc2=$?
wait "$first"
[ "$rc2" = 0 ]; check "the second run waits and then succeeds" $? "rc=$rc2 $(cat "$WORK/err2")"
[ "$(grep -v -e '^scope=' "$STUB_LOG" | tr '\n' ',')" = "start first,end first,start second,end second," ]
check "the runs never overlap" $? "$(tr '\n' ',' < "$STUB_LOG")"
grep -qi 'waiting' "$WORK/err2"; check "the waiting run says it is waiting for its turn" $? "$(cat "$WORK/err2")"

# 8. wait limit: the second run gives up with exit 75 and a clear message, and never starts jest
reset
(cd "$WORK/proj" && STUB_LABEL=first STUB_SLEEP=3 "$SCRIPT" a.test.ts > /dev/null 2>&1) &
first=$!
wait_started first
(cd "$WORK/proj" && STUB_LABEL=second SAFE_JEST_WAIT_SECONDS=1 "$SCRIPT" b.test.ts > "$WORK/out2" 2> "$WORK/err2"); rc2=$?
[ "$rc2" = 75 ]; check "after the wait limit the script exits 75" $? "rc=$rc2"
grep -qi 'gave up\|giving up\|timed out' "$WORK/err2" && grep -q '1' "$WORK/err2"; check "the wait-limit message is clear" $? "$(cat "$WORK/err2")"
wait "$first"
! grep -q 'start second' "$STUB_LOG"; check "the run that gave up never started jest" $? "$(cat "$STUB_LOG")"

# 9. memory limiting unavailable: one note, and the run still happens
reset; SAFE_JEST_SYSTEMD_RUN="$WORK/bin/no-such-command" run a.test.ts
[ "$(rc)" = 0 ] && has_arg a.test.ts; check "without systemd-run the run still happens" $? "rc=$(rc)"
[ "$(wc -l < "$WORK/err")" = 1 ] && grep -qi 'memory limit' "$WORK/err" && grep -qi 'not applied' "$WORK/err"
check "without systemd-run one stderr line says the memory limit is not applied" $? "$(cat "$WORK/err")"
reset; SAFE_JEST_SYSTEMD_RUN="$WORK/bin/sysd-broken" run a.test.ts
[ "$(rc)" = 0 ] && has_arg a.test.ts; check "a failing systemd-run probe still lets the run happen" $? "rc=$(rc)"
[ "$(wc -l < "$WORK/err")" = 1 ] && grep -qi 'not applied' "$WORK/err"; check "a failing probe gives one line saying why" $? "$(cat "$WORK/err")"
grep -q 'probe broke' "$WORK/err"; check "the line carries the reason" $? "$(cat "$WORK/err")"

# 10. the jest command: auto-detected from the lock file in the cwd or a parent, overridable
unset SAFE_JEST_CMD
export PATH="$WORK/bin:$PATH"
mkdir -p "$WORK/mono/sub/pkg" "$WORK/mono2" "$WORK/mono3"
touch "$WORK/mono/yarn.lock" "$WORK/mono2/pnpm-lock.yaml"
cmd_in() { reset; (cd "$1" && "$SCRIPT" x.test.ts) > "$WORK/out" 2> "$WORK/err"; }
cmd_in "$WORK/mono/sub/pkg" >/dev/null; grep -q '^yarn jest .*x.test.ts' "$STUB_ARGS"
check "yarn.lock in a parent directory selects yarn jest" $? "$(cat "$STUB_ARGS")"
cmd_in "$WORK/mono2"; grep -q '^pnpm exec jest .*x.test.ts' "$STUB_ARGS"; check "pnpm-lock.yaml selects pnpm exec jest" $? "$(cat "$STUB_ARGS")"
cmd_in "$WORK/mono3"; grep -q '^npx --no-install jest .*x.test.ts' "$STUB_ARGS"; check "no lock file selects npx --no-install jest" $? "$(cat "$STUB_ARGS")"
export SAFE_JEST_CMD="$WORK/bin/jest-stub"
reset; SAFE_JEST_CMD="$WORK/bin/jest-stub --extra" run a.test.ts
has_arg --extra; check "SAFE_JEST_CMD overrides the command and may carry its own arguments" $? "$(cat "$STUB_ARGS" 2>/dev/null)"

# 11. the shared SAFE_RUN_* names apply when no SAFE_JEST_* name is set, and the SAFE_JEST_* names win over them
reset; SAFE_JEST_LOCK_FILE= SAFE_RUN_LOCK_FILE="$WORK/shared-lock" SAFE_RUN_MEMORY_MAX=2G run a.test.ts
grep -q 'MemoryMax=2G' "$SYSD_LOG" && [ -e "$WORK/shared-lock" ]; check "SAFE_RUN_MEMORY_MAX and SAFE_RUN_LOCK_FILE apply when the SAFE_JEST_* ones are not set" $? "$(cat "$SYSD_LOG")"
reset; SAFE_RUN_MEMORY_MAX=2G SAFE_JEST_MEMORY_MAX=1G run a.test.ts
grep -q 'MemoryMax=1G' "$SYSD_LOG"; check "SAFE_JEST_MEMORY_MAX wins over SAFE_RUN_MEMORY_MAX" $? "$(cat "$SYSD_LOG")"
reset; SAFE_RUN_LOCK_FILE="$WORK/shared-lock" SAFE_RUN_WAIT_SECONDS=1 SAFE_JEST_LOCK_FILE="$WORK/own-lock" bash -c '
  exec 8> "$SAFE_RUN_LOCK_FILE"; flock -n 8
  cd "$1/proj" && "$2" a.test.ts' _ "$WORK" "$SCRIPT" > "$WORK/out" 2> "$WORK/err"; r=$?
[ "$r" = 0 ]; check "SAFE_JEST_LOCK_FILE gives safe-jest a lock of its own, apart from the shared one" $? "rc=$r $(cat "$WORK/err")"

# 12. safe-jest's worker count comes from SAFE_JEST_WORKERS only, and the shared worker limits follow it
export STUB_ENV="$WORK/env"
unset SAFE_RUN_WORKERS VITEST_MAX_THREADS VITEST_MAX_FORKS VITEST_MAX_WORKERS VITEST_MIN_THREADS VITEST_MIN_FORKS
reset; SAFE_JEST_WORKERS=3 run a.test.ts
has_arg --maxWorkers=3 && grep -qxF VITEST_MAX_WORKERS=3 "$STUB_ENV" && grep -qxF VITEST_MAX_THREADS=3 "$STUB_ENV"; check "SAFE_JEST_WORKERS sets safe-jest's worker flag and the shared worker limits alike" $? "$(cat "$STUB_ARGS") $(cat "$STUB_ENV")"
reset; SAFE_RUN_WORKERS=5 run a.test.ts
has_arg --maxWorkers=2 && grep -qxF VITEST_MAX_WORKERS=2 "$STUB_ENV"; check "SAFE_RUN_WORKERS does not change safe-jest's worker count (still 2)" $? "$(cat "$STUB_ARGS") $(cat "$STUB_ENV")"

echo; echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
