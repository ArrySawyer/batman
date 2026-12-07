#!/usr/bin/env bash
# Tests for safe-run and safe-vitest. Everything happens in throwaway directories under $TMPDIR, with stub commands and a
# stub for the memory-limiting command; the machine-wide lock file and the wait limit are overridden by environment variables.
# The last section runs real vitest installs, only when REAL_VITEST_ROOT names a checkout whose packages have vitest
# installed (node_modules/vitest at packages/*/* or packages/*/*/*) or a pnpm store directory (.pnpm, with vitest@*/node_modules/vitest);
# it says so when it does not run.
# Usage: bin/test-safe-run.sh      or      REAL_VITEST_ROOT=/path/to/checkout bin/test-safe-run.sh

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SAFE_RUN="$HERE/safe-run"
SAFE_VITEST="$HERE/safe-vitest"
SAFE_JEST="$HERE/safe-jest"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/safe-run-test.XXXXXX")" || exit 1
trap 'rm -rf "$WORK"' EXIT

PASS=0; FAIL=0
ok()   { PASS=$((PASS + 1)); echo "PASS  $1"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL  $1"; [ -n "${2:-}" ] && echo "      $2"; }
check() { if [ "$2" -eq 0 ]; then ok "$1"; else fail "$1" "${3:-}"; fi; }

mkdir -p "$WORK/bin" "$WORK/proj"
# Stub command: records its arguments, the environment the tool cares about and whether it ran in the stub scope, then acts.
cat > "$WORK/bin/cmd-stub" <<'STUB'
#!/usr/bin/env bash
echo "start ${STUB_LABEL:-run}" >> "$STUB_LOG"
printf '%s\n' "$@" > "$STUB_ARGS"
env | grep -E '^(NODE_OPTIONS|MALLOC_ARENA_MAX|VITEST_[A-Z_]*)=' | sort > "$STUB_ENV"
echo "scope=${STUB_IN_SCOPE:-no}" >> "$STUB_LOG"
[ -n "${STUB_FD9:-}" ] && readlink "/proc/$$/fd/9" > "$STUB_FD9"
[ -n "${STUB_BG:-}" ] && { setsid sleep "$STUB_BG" > /dev/null 2>&1 & echo $! > "$STUB_BG_PID"; }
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
for n in yarn pnpm npx; do printf '#!/usr/bin/env bash\necho "%s $*" > "$STUB_ARGS"\n' "$n" > "$WORK/bin/$n"; done
chmod +x "$WORK"/bin/*

export STUB_LOG="$WORK/stub.log" STUB_ARGS="$WORK/args" STUB_ENV="$WORK/env" SYSD_LOG="$WORK/sysd.log"
export SAFE_RUN_LOCK_FILE="$WORK/lock" SAFE_RUN_WAIT_SECONDS=5 SAFE_RUN_SYSTEMD_RUN="$WORK/bin/sysd-stub"
export SAFE_VITEST_CMD="$WORK/bin/cmd-stub"
export SAFE_JEST_CMD="$WORK/bin/cmd-stub"
unset SAFE_RUN_MEMORY_MAX SAFE_RUN_WORKERS SAFE_VITEST_VERSION SAFE_JEST_LOCK_FILE SAFE_JEST_WORKERS
unset NODE_OPTIONS MALLOC_ARENA_MAX VITEST_MAX_THREADS VITEST_MIN_THREADS VITEST_MAX_FORKS VITEST_MIN_FORKS VITEST_MAX_WORKERS

reset() { rm -f "$STUB_LOG" "$STUB_ARGS" "$STUB_ENV" "$SYSD_LOG" "$WORK/fd9"; : > "$STUB_LOG"; : > "$SYSD_LOG"; }
# in_proj <script> <args...>: run a script in the project directory, capturing stdout, stderr and the exit status.
in_proj() { local s="$1"; shift; (cd "$WORK/proj" && "$s" "$@") > "$WORK/out" 2> "$WORK/err"; echo $? > "$WORK/rc"; }
run()     { in_proj "$SAFE_RUN" -- "$WORK/bin/cmd-stub" "$@"; }
vitest()  { in_proj "$SAFE_VITEST" "$@"; }
rc() { cat "$WORK/rc"; }
has_arg() { grep -qxF -- "$1" "$STUB_ARGS"; }
no_arg() { ! grep -qxF -- "$1" "$STUB_ARGS"; }
has_env() { grep -qxF -- "$1" "$STUB_ENV"; }
no_env() { ! grep -q -- "^$1=" "$STUB_ENV"; }
wait_started() { local i; for i in $(seq 100); do grep -qxF "start $1" "$STUB_LOG" && return 0; sleep 0.1; done; return 1; }

# 1. the command runs unchanged inside the memory scope, nothing is added to its arguments
reset; run src/a.test.ts --some-flag "a value"
[ "$(rc)" = 0 ]; check "a clean run exits 0" $? "rc=$(rc) $(cat "$WORK/err")"
[ "$(cat "$STUB_ARGS")" = "$(printf 'src/a.test.ts\n--some-flag\na value')" ]; check "the command gets its arguments unchanged and none added" $? "$(cat "$STUB_ARGS")"
grep -q '^scope=yes' "$STUB_LOG"; check "the command runs inside the memory-limiting command" $?
grep -q -- '--user' "$SYSD_LOG" && grep -q -- '--scope' "$SYSD_LOG" && grep -q -- '--collect' "$SYSD_LOG" && grep -q 'MemoryMax=3G' "$SYSD_LOG" && grep -q 'MemorySwapMax=0' "$SYSD_LOG" && grep -q -- '-p OOMPolicy=kill' "$SYSD_LOG"
check "user scope, collected when done, 3G maximum, no swap, kill the whole run on out of memory" $? "$(cat "$SYSD_LOG")"
[ ! -s "$WORK/err" ]; check "a clean run prints nothing to stderr" $? "$(cat "$WORK/err")"
reset; in_proj "$SAFE_RUN" "$WORK/bin/cmd-stub" plain
[ "$(rc)" = 0 ] && has_arg plain; check "the -- before the command is optional" $? "rc=$(rc) $(cat "$WORK/err")"
reset; in_proj "$SAFE_RUN"
[ "$(rc)" = 2 ] && grep -qi 'usage' "$WORK/err"; check "no command prints usage and exits 2" $? "rc=$(rc) $(cat "$WORK/err")"
reset; SAFE_RUN_MEMORY_MAX=1G run
grep -q 'MemoryMax=1G' "$SYSD_LOG"; check "SAFE_RUN_MEMORY_MAX changes the memory maximum" $?

# 2. the exit status is the command's; only kills get the memory message
reset; STUB_EXIT=1 run
[ "$(rc)" = 1 ] && ! grep -qi 'memory' "$WORK/err"; check "a failing command keeps exit 1 and gets no memory message" $? "rc=$(rc) $(cat "$WORK/err")"
reset; STUB_EXIT=7 run
[ "$(rc)" = 7 ]; check "any other exit status is kept" $? "rc=$(rc)"
reset; STUB_KILL=1 run
[ "$(rc)" = 137 ] && grep -q 'exit 137' "$WORK/err" && grep -qi 'killed' "$WORK/err" && grep -qi 'memory' "$WORK/err" && grep -qi 'retry' "$WORK/err"
check "a killed run keeps 137 and says it was a memory kill and what to retry with" $? "rc=$(rc) $(cat "$WORK/err")"
reset; SAFE_RUN_WAIT_SECONDS=1 run
[ "$(rc)" = 0 ]; check "the lock is free again after a killed run" $? "rc=$(rc) $(cat "$WORK/err")"
reset; STUB_EXIT=143 run
[ "$(rc)" = 143 ] && grep -q 'exit 143' "$WORK/err" && grep -qi 'memory' "$WORK/err" && grep -qi 'retry' "$WORK/err"
check "exit 143 keeps its status and gets the memory message" $? "rc=$(rc) $(cat "$WORK/err")"
reset; STUB_EXIT=134 run
[ "$(rc)" = 134 ] && grep -q 'exit 134' "$WORK/err" && grep -qi 'heap\|memory' "$WORK/err" && grep -qi 'retry' "$WORK/err"
check "exit 134 keeps its status and gets the out-of-heap message" $? "rc=$(rc) $(cat "$WORK/err")"

# 3. two runs take turns, the wait is logged, the wait limit gives exit 75
reset
(cd "$WORK/proj" && STUB_LABEL=first STUB_SLEEP=1 "$SAFE_RUN" -- "$WORK/bin/cmd-stub" > /dev/null 2>&1) &
first=$!
wait_started first
(cd "$WORK/proj" && STUB_LABEL=second "$SAFE_RUN" -- "$WORK/bin/cmd-stub" > "$WORK/out2" 2> "$WORK/err2"); rc2=$?
wait "$first"
[ "$rc2" = 0 ]; check "the second run waits and then succeeds" $? "rc=$rc2 $(cat "$WORK/err2")"
[ "$(grep -v -e '^scope=' "$STUB_LOG" | tr '\n' ',')" = "start first,end first,start second,end second," ]; check "the runs never overlap" $? "$(tr '\n' ',' < "$STUB_LOG")"
grep -qi 'waiting' "$WORK/err2" && grep -qE 'after [0-9]+s|waited [0-9]+s' "$WORK/err2"; check "the queueing and the time waited are logged" $? "$(cat "$WORK/err2")"
reset
(cd "$WORK/proj" && STUB_LABEL=first STUB_SLEEP=3 "$SAFE_RUN" -- "$WORK/bin/cmd-stub" > /dev/null 2>&1) &
first=$!
wait_started first
(cd "$WORK/proj" && STUB_LABEL=second SAFE_RUN_WAIT_SECONDS=1 "$SAFE_RUN" -- "$WORK/bin/cmd-stub" > "$WORK/out2" 2> "$WORK/err2"); rc2=$?
[ "$rc2" = 75 ]; check "after the wait limit it exits 75" $? "rc=$rc2"
grep -qi 'gave up' "$WORK/err2" && grep -q '1s' "$WORK/err2" && grep -qi 'nothing was run' "$WORK/err2"; check "the wait-limit message is clear" $? "$(cat "$WORK/err2")"
wait "$first"
! grep -q 'start second' "$STUB_LOG"; check "the run that gave up never started the command" $? "$(cat "$STUB_LOG")"

# 4. a child that outlives the command keeps the lock until it exits
reset; STUB_BG=3 STUB_BG_PID="$WORK/bg.pid" run
[ "$(rc)" = 0 ]; check "a command that leaves a child running exits with its own status" $? "rc=$(rc) $(cat "$WORK/err")"
SAFE_RUN_WAIT_SECONDS=1 run
[ "$(rc)" = 75 ]; check "the child still holds the lock after the command ended, so the next run gives up" $? "rc=$(rc) $(cat "$WORK/err")"
kill "$(cat "$WORK/bg.pid")" 2> /dev/null
for _ in $(seq 50); do SAFE_RUN_WAIT_SECONDS=1 run; [ "$(rc)" = 0 ] && break; sleep 0.1; done
[ "$(rc)" = 0 ]; check "the lock is free once the child has exited" $? "rc=$(rc) $(cat "$WORK/err")"

# 4b. stdin reaches the command
printf 'hello\n' | (cd "$WORK/proj" && "$SAFE_RUN" -- cat) > "$WORK/out" 2> "$WORK/err"
[ "$(cat "$WORK/out")" = hello ]; check "stdin is passed to the command" $? "$(cat "$WORK/out") $(cat "$WORK/err")"
printf 'from file\n' > "$WORK/in"; (cd "$WORK/proj" && "$SAFE_RUN" -- cat) < "$WORK/in" > "$WORK/out" 2> "$WORK/err"
[ "$(cat "$WORK/out")" = "from file" ]; check "stdin from a file reaches the command" $? "$(cat "$WORK/out")"

# 5. the default lock is not tied to jest, and is the one every wrapper uses
reset; STUB_FD9="$WORK/fd9" SAFE_RUN_LOCK_FILE= SAFE_RUN_WAIT_SECONDS=1 run
if [ "$(rc)" = 75 ]; then echo "default lock file check not run: another run holds the machine-wide lock right now"
else
  [ "$(cat "$WORK/fd9")" = /tmp/safe-run.lock ]; check "the default lock file is /tmp/safe-run.lock" $? "$(cat "$WORK/fd9" 2>/dev/null)"
fi

# 6. defaults exported into the run only when the caller has not set them
reset; run
has_env NODE_OPTIONS=--max-old-space-size=2304; check "Node heap limit is three quarters of the 3G memory limit" $? "$(cat "$STUB_ENV")"
has_env MALLOC_ARENA_MAX=2; check "MALLOC_ARENA_MAX defaults to 2" $? "$(cat "$STUB_ENV")"
has_env VITEST_MAX_THREADS=2 && has_env VITEST_MAX_FORKS=2 && has_env VITEST_MAX_WORKERS=2 && has_env VITEST_MIN_THREADS=1 && has_env VITEST_MIN_FORKS=1
check "vitest worker limits default to 2 (older and newer names), with a minimum of 1" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_MEMORY_MAX=2G run; has_env NODE_OPTIONS=--max-old-space-size=1536; check "the Node heap limit follows the memory limit (2G)" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_MEMORY_MAX=512M run; has_env NODE_OPTIONS=--max-old-space-size=384; check "the Node heap limit understands M (512M)" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_MEMORY_MAX=1048576K run; has_env NODE_OPTIONS=--max-old-space-size=768; check "the Node heap limit understands K (1048576K)" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_MEMORY_MAX=1.5G run; has_env NODE_OPTIONS=--max-old-space-size=1152; check "the Node heap limit understands a decimal (1.5G)" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_MEMORY_MAX=infinity run; no_env NODE_OPTIONS; check "an unparseable memory limit sets no Node heap limit" $? "$(cat "$STUB_ENV")"
reset; NODE_OPTIONS="--max-old-space-size=100" run; has_env NODE_OPTIONS=--max-old-space-size=100; check "a caller's own heap limit is left alone" $? "$(cat "$STUB_ENV")"
reset; NODE_OPTIONS="--max_old_space_size=100" run; has_env NODE_OPTIONS=--max_old_space_size=100; check "a caller's heap limit with underscores is left alone" $? "$(cat "$STUB_ENV")"
reset; NODE_OPTIONS="--require ./x.js" run; has_env "NODE_OPTIONS=--require ./x.js --max-old-space-size=2304"; check "other NODE_OPTIONS are kept and the heap limit is added after them" $? "$(cat "$STUB_ENV")"
reset; MALLOC_ARENA_MAX=8 VITEST_MAX_THREADS=5 VITEST_MIN_FORKS=3 run
has_env MALLOC_ARENA_MAX=8 && has_env VITEST_MAX_THREADS=5 && has_env VITEST_MIN_FORKS=3 && has_env VITEST_MAX_FORKS=2; check "a caller's own values win, the rest still get defaults" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_WORKERS=3 run; has_env VITEST_MAX_WORKERS=3 && has_env VITEST_MAX_THREADS=3 && has_env VITEST_MIN_THREADS=1; check "SAFE_RUN_WORKERS changes the vitest worker limits" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_WORKERS=1 run; has_env VITEST_MIN_THREADS=1 && has_env VITEST_MAX_THREADS=1; check "the minimum never exceeds the maximum (1 worker)" $? "$(cat "$STUB_ENV")"

# 7. memory limiting unavailable: one note, and the run still happens
reset; SAFE_RUN_SYSTEMD_RUN="$WORK/bin/no-such-command" run a
[ "$(rc)" = 0 ] && has_arg a; check "without systemd-run the run still happens" $? "rc=$(rc)"
[ "$(wc -l < "$WORK/err")" = 1 ] && grep -qi 'memory limit' "$WORK/err" && grep -qi 'not applied' "$WORK/err"; check "without systemd-run one stderr line says the memory limit is not applied" $? "$(cat "$WORK/err")"
printf '#!/usr/bin/env bash\necho "probe broke" >&2\nexit 1\n' > "$WORK/bin/sysd-broken"; chmod +x "$WORK/bin/sysd-broken"
reset; SAFE_RUN_SYSTEMD_RUN="$WORK/bin/sysd-broken" run a
[ "$(rc)" = 0 ] && [ "$(wc -l < "$WORK/err")" = 1 ] && grep -q 'probe broke' "$WORK/err"; check "a failing systemd-run probe still runs, with one line giving the reason" $? "$(cat "$WORK/err")"

printf '#!/usr/bin/env bash\ncase "$*" in *OOMPolicy*) echo "Unknown assignment OOMPolicy" >&2; exit 1 ;; esac\nexec "%s/sysd-stub" "$@"\n' "$WORK/bin" > "$WORK/bin/sysd-old"; chmod +x "$WORK/bin/sysd-old"
reset; SAFE_RUN_SYSTEMD_RUN="$WORK/bin/sysd-old" run a
last="$(tail -n 1 "$SYSD_LOG")"
[ "$(rc)" = 0 ] && grep -q '^scope=yes' "$STUB_LOG" && [[ "$last" == *MemoryMax=3G* && "$last" == *MemorySwapMax=0* && "$last" != *OOMPolicy* ]]
check "a systemd without OOMPolicy still gets the memory limit and no swap, only without OOMPolicy" $? "rc=$(rc) $(cat "$SYSD_LOG")"
[ "$(wc -l < "$WORK/err")" = 1 ] && grep -q 'OOMPolicy' "$WORK/err" && ! grep -qi 'not applied: ' "$WORK/err"; check "that case gets one stderr line naming OOMPolicy" $? "$(cat "$WORK/err")"

# 8. vitest run, never watch, no --ci, workers by installed version
reset; SAFE_VITEST_VERSION=2.1.9 vitest src/a.test.ts -t "some name"
[ "$(rc)" = 0 ]; check "a clean vitest run exits 0" $? "rc=$(rc) $(cat "$WORK/err")"
[ "$(head -n 1 "$STUB_ARGS")" = run ]; check "it runs 'vitest run'" $? "$(cat "$STUB_ARGS")"
has_arg src/a.test.ts && has_arg -t && has_arg "some name"; check "caller arguments pass through" $? "$(cat "$STUB_ARGS")"
no_arg --ci; check "--ci is never added" $? "$(cat "$STUB_ARGS")"
grep -q '^scope=yes' "$STUB_LOG"; check "vitest runs inside the memory-limiting command" $?
reset; SAFE_VITEST_VERSION=2.1.9 vitest --watch --watch=true -w src/a.test.ts
no_arg --watch && no_arg --watch=true && no_arg -w && has_arg src/a.test.ts && has_arg run; check "watch flags are dropped, other arguments stay" $? "$(cat "$STUB_ARGS")"
for word in run watch dev; do
  reset; SAFE_VITEST_VERSION=2.1.9 vitest $word a.test.ts
  [ "$(grep -cxE 'run|watch|dev' "$STUB_ARGS")" = 1 ] && [ "$(head -n 1 "$STUB_ARGS")" = run ] && has_arg a.test.ts; check "a leading '$word' from the caller still gives exactly one 'vitest run'" $? "$(cat "$STUB_ARGS")"
done
reset; SAFE_VITEST_VERSION=2.1.9 vitest a.test.ts -t run
[ "$(grep -cx run "$STUB_ARGS")" = 2 ]; check "a 'run' that is not leading (a test name here) is kept" $? "$(cat "$STUB_ARGS")"
for v in 1.2.2 2.1.9 3.0.9; do
  reset; SAFE_VITEST_VERSION=$v vitest a.test.ts
  has_arg --maxWorkers=2 && has_arg --minWorkers=1; check "vitest $v gets --maxWorkers=2 and --minWorkers=1" $? "$(cat "$STUB_ARGS")"
done
reset; SAFE_VITEST_VERSION=4.1.0 vitest a.test.ts
has_arg --maxWorkers=2 && ! grep -q -- '--minWorkers' "$STUB_ARGS"; check "vitest 4 gets --maxWorkers=2 and no --minWorkers (it has none)" $? "$(cat "$STUB_ARGS")"
reset; SAFE_VITEST_VERSION=0.32.4 vitest a.test.ts
! grep -q -- 'Workers' "$STUB_ARGS" && has_env VITEST_MAX_THREADS=2 && has_env VITEST_MIN_THREADS=1; check "vitest 0.x gets no worker flag (it has none); the environment limits apply" $? "$(cat "$STUB_ARGS") $(cat "$STUB_ENV")"
reset; SAFE_VITEST_VERSION=0.32.4 vitest a.test.ts; head -n 1 "$STUB_ARGS" | grep -qx run; check "vitest 0.x still gets 'run'" $?
reset; SAFE_VITEST_VERSION=unknown vitest a.test.ts
! grep -q -- 'Workers' "$STUB_ARGS" && has_arg run; check "an unrecognised version gets no worker flag, only the environment limits" $? "$(cat "$STUB_ARGS")"
reset; SAFE_RUN_WORKERS=4 SAFE_VITEST_VERSION=3.0.9 vitest a.test.ts
has_arg --maxWorkers=4 && has_arg --minWorkers=1 && has_env VITEST_MAX_THREADS=4; check "SAFE_RUN_WORKERS changes the worker count (flags and environment)" $? "$(cat "$STUB_ARGS") $(cat "$STUB_ENV")"
reset; SAFE_RUN_WORKERS=1 SAFE_VITEST_VERSION=3.0.9 vitest a.test.ts
has_arg --maxWorkers=1 && has_arg --minWorkers=1; check "one worker is valid (minimum 1, maximum 1)" $? "$(cat "$STUB_ARGS")"
for override in "--maxWorkers=3" "--maxWorkers 3" "--max-workers=3" "--poolOptions.threads.maxThreads=3" "--pool-options.forks.maxForks=3"; do
  reset; SAFE_VITEST_VERSION=2.1.9 vitest a.test.ts $override
  no_arg --maxWorkers=2 && has_arg "${override%% *}" && has_arg --minWorkers=1; check "caller's $override wins the maximum: no maximum flag, the minimum flag stays" $? "$(cat "$STUB_ARGS")"
  no_env VITEST_MAX_THREADS && no_env VITEST_MAX_FORKS && no_env VITEST_MAX_WORKERS && has_env VITEST_MIN_THREADS=1 && has_env VITEST_MIN_FORKS=1; check "caller's $override: no maximum variables exported, the minimum variables are" $? "$(cat "$STUB_ENV")"
done
for override in "--minWorkers=1" "--minWorkers 1" "--min-workers=1" "--poolOptions.threads.minThreads=1" "--pool-options.forks.minForks=1"; do
  reset; SAFE_VITEST_VERSION=2.1.9 vitest a.test.ts $override
  has_arg --maxWorkers=2 && has_arg "${override%% *}" && [ "$(grep -c -- 'inWorkers\|min-workers' "$STUB_ARGS")" -le 1 ]; check "caller's $override wins the minimum: the maximum flag stays, no minimum flag added" $? "$(cat "$STUB_ARGS")"
  has_env VITEST_MAX_THREADS=2 && has_env VITEST_MAX_FORKS=2 && has_env VITEST_MAX_WORKERS=2 && no_env VITEST_MIN_THREADS && no_env VITEST_MIN_FORKS; check "caller's $override: the maximum variables are exported, no minimum variables" $? "$(cat "$STUB_ENV")"
done
reset; SAFE_VITEST_VERSION=2.1.9 vitest a.test.ts --maxWorkers=3 --minWorkers=2
no_arg --maxWorkers=2 && no_arg --minWorkers=1; check "caller's own maximum and minimum: nothing added" $? "$(cat "$STUB_ARGS")"
no_env VITEST_MAX_THREADS && no_env VITEST_MIN_THREADS && no_env VITEST_MAX_WORKERS; check "caller's own maximum and minimum: no worker variables exported" $? "$(cat "$STUB_ENV")"
for other in "--poolOptions.threads.isolate=false" "--pool-options.forks.isolate=false" "--fileParallelism=true" "--no-file-parallelism" "--fileParallelism=false" "--threads" "--single-thread"; do
  reset; SAFE_VITEST_VERSION=2.1.9 vitest a.test.ts $other
  has_arg --maxWorkers=2 && has_arg --minWorkers=1 && has_arg "$other"; check "$other does not limit workers: the cap and the minimum are still added" $? "$(cat "$STUB_ARGS")"
  has_env VITEST_MAX_THREADS=2 && has_env VITEST_MIN_THREADS=1; check "$other: the worker variables are still exported" $? "$(cat "$STUB_ENV")"
done
reset; SAFE_VITEST_VERSION=4.1.0 vitest a.test.ts --maxWorkers=3
no_arg --maxWorkers=2 && no_env VITEST_MAX_WORKERS; check "vitest 4 with the caller's --maxWorkers: no maximum flag or variable added" $? "$(cat "$STUB_ARGS") $(cat "$STUB_ENV")"
reset; SAFE_RUN_OWN_MAX=1 SAFE_RUN_OWN_MIN=1 SAFE_VITEST_VERSION=0.32.4 vitest a.test.ts
has_env VITEST_MAX_THREADS=2 && has_env VITEST_MIN_THREADS=1; check "safe-vitest sets the markers itself, so ones inherited from the caller do not turn the defaults off" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_OWN_MAX=1 run
no_env VITEST_MAX_THREADS && no_env VITEST_MAX_FORKS && no_env VITEST_MAX_WORKERS && has_env VITEST_MIN_THREADS=1 && has_env VITEST_MIN_FORKS=1 && has_env MALLOC_ARENA_MAX=2; check "safe-run with SAFE_RUN_OWN_MAX exports no maximum variables, but the minimums and the other defaults" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_OWN_MIN=1 run
has_env VITEST_MAX_THREADS=2 && has_env VITEST_MAX_WORKERS=2 && no_env VITEST_MIN_THREADS && no_env VITEST_MIN_FORKS; check "safe-run with SAFE_RUN_OWN_MIN exports no minimum variables, but the maximums" $? "$(cat "$STUB_ENV")"
reset; SAFE_RUN_OWN_MAX=1 VITEST_MAX_THREADS=5 run
has_env VITEST_MAX_THREADS=5 && no_env VITEST_MAX_FORKS; check "a vitest maximum variable the caller set is kept when SAFE_RUN_OWN_MAX is set" $? "$(cat "$STUB_ENV")"
reset; SAFE_VITEST_VERSION=2.1.9 vitest -- a.test.ts
[ "$(head -n 4 "$STUB_ARGS" | tr '\n' ' ')" = "run --maxWorkers=2 --minWorkers=1 -- " ] && [ "$(tail -n 1 "$STUB_ARGS")" = "a.test.ts" ]; check "our arguments come before the caller's --, so they are not taken as test filters" $? "$(cat "$STUB_ARGS")"

# 9. the vitest command: auto-detected from the lock file in the cwd or a parent, overridable
unset SAFE_VITEST_CMD
export PATH="$WORK/bin:$PATH" SAFE_VITEST_VERSION=2.1.9
mkdir -p "$WORK/mono/sub/pkg" "$WORK/mono2" "$WORK/mono3"
touch "$WORK/mono/yarn.lock" "$WORK/mono2/pnpm-lock.yaml"
cmd_in() { reset; (cd "$1" && "$SAFE_VITEST" x.test.ts) > "$WORK/out" 2> "$WORK/err"; }
cmd_in "$WORK/mono/sub/pkg"; grep -q '^yarn vitest run .*x.test.ts' "$STUB_ARGS"; check "yarn.lock in a parent directory selects yarn vitest" $? "$(cat "$STUB_ARGS")"
cmd_in "$WORK/mono2"; grep -q '^pnpm exec vitest run .*x.test.ts' "$STUB_ARGS"; check "pnpm-lock.yaml selects pnpm exec vitest" $? "$(cat "$STUB_ARGS")"
cmd_in "$WORK/mono3"; grep -q '^npx --no-install vitest run .*x.test.ts' "$STUB_ARGS"; check "no lock file selects npx --no-install vitest" $? "$(cat "$STUB_ARGS")"
export SAFE_VITEST_CMD="$WORK/bin/cmd-stub"
reset; SAFE_VITEST_CMD="$WORK/bin/cmd-stub --extra" vitest a.test.ts
has_arg --extra && [ "$(head -n 1 "$STUB_ARGS")" = --extra ] && has_arg run; check "SAFE_VITEST_CMD overrides the command and may carry its own arguments" $? "$(cat "$STUB_ARGS" 2>/dev/null)"
unset SAFE_VITEST_VERSION

# 10. one shared lock: a jest run, a vitest run and a plain safe-run command queue behind each other, whichever starts first
launch() {
  case "$1" in
    jest) "$SAFE_JEST" a.test.ts ;;
    vitest) SAFE_VITEST_VERSION=2.1.9 "$SAFE_VITEST" a.test.ts ;;
    build) "$SAFE_RUN" -- "$WORK/bin/cmd-stub" ;;
  esac
}
# queues <first> <second>: the first run holds the lock for a second; the second waits, then runs after it. Sets QUEUE_INFO.
queues() {
  local first="$1" second="$2" rc2 pid
  reset
  (cd "$WORK/proj" && export STUB_LABEL="$first" STUB_SLEEP=1 && launch "$first") > /dev/null 2>&1 &
  pid=$!
  wait_started "$first"
  (cd "$WORK/proj" && export STUB_LABEL="$second" && launch "$second") > "$WORK/out2" 2> "$WORK/err2"; rc2=$?
  wait "$pid"
  QUEUE_INFO="rc=$rc2 $(tr '\n' ',' < "$STUB_LOG") $(cat "$WORK/err2")"
  [ "$rc2" = 0 ] && [ "$(grep -v -e '^scope=' "$STUB_LOG" | tr '\n' ',')" = "start $first,end $first,start $second,end $second," ] && grep -qi 'waiting' "$WORK/err2"
}
queues jest vitest; check "a vitest run waits for a jest run on the shared lock" $? "$QUEUE_INFO"
queues vitest jest; check "a jest run waits for a vitest run on the shared lock" $? "$QUEUE_INFO"
queues vitest build; check "a plain safe-run command waits for a vitest run on the shared lock" $? "$QUEUE_INFO"
reset; STUB_KILL=1 vitest a.test.ts
[ "$(rc)" = 137 ] && grep -qi 'memory' "$WORK/err" && grep -q 'safe-vitest' "$WORK/err"; check "a killed vitest run keeps 137 and the message names safe-vitest" $? "rc=$(rc) $(cat "$WORK/err")"

# 11. real vitest: one tiny test file per installed version, in a throwaway directory with the package's node_modules linked
declare -A REAL_PKG
if [ -n "${REAL_VITEST_ROOT:-}" ]; then
  for pkg in "$REAL_VITEST_ROOT"/packages/*/* "$REAL_VITEST_ROOT"/packages/*/*/* "$REAL_VITEST_ROOT"/vitest@*; do
    [ -e "$pkg/node_modules/vitest/package.json" ] || continue
    v="$(node -p "require('$pkg/node_modules/vitest/package.json').version" 2> /dev/null)" || continue
    major_minor="${v%.*}"
    [ -n "${REAL_PKG[$major_minor]:-}" ] || REAL_PKG[$major_minor]="$pkg"
  done
fi
if [ "${#REAL_PKG[@]}" -eq 0 ]; then
  echo "real vitest checks not run: set REAL_VITEST_ROOT to a checkout whose packages have vitest installed"
else
  unset SAFE_VITEST_CMD SAFE_VITEST_VERSION
  for key in "${!REAL_PKG[@]}"; do
    pkg="${REAL_PKG[$key]}"
    version="$(node -p "require('$pkg/node_modules/vitest/package.json').version")"
    d="$WORK/real-$version"; mkdir -p "$d"
    ln -s "$pkg/node_modules" "$d/node_modules"
    printf '{"name":"real-check","private":true}\n' > "$d/package.json"
    printf "import { expect, test } from 'vitest'\ntest('adds', () => { expect(1 + 1).toBe(2) })\n" > "$d/a.test.ts"
    export SAFE_VITEST_CMD="node $pkg/node_modules/vitest/vitest.mjs"
    (cd "$d" && "$SAFE_VITEST" a.test.ts) > "$WORK/out" 2> "$WORK/err"; r=$?
    [ "$r" = 0 ] && grep -qiE '1 passed|Tests +1 passed' "$WORK/out"; check "real vitest $version runs one test file through safe-vitest" $? "rc=$r $(tail -n 8 "$WORK/out") $(cat "$WORK/err")"
    (cd "$d" && SAFE_RUN_WORKERS=1 "$SAFE_VITEST" a.test.ts) > "$WORK/out" 2> "$WORK/err"; r=$?
    [ "$r" = 0 ]; check "real vitest $version runs with one worker" $? "rc=$r $(tail -n 8 "$WORK/out") $(cat "$WORK/err")"
    for w in 1 2 3; do
      if [ "${version%%.*}" = 0 ]; then own="VITEST_MAX_THREADS=$w"; else own="--maxWorkers=$w"; fi
      (cd "$d" && if [ "${version%%.*}" = 0 ]; then VITEST_MAX_THREADS=$w "$SAFE_VITEST" a.test.ts; else "$SAFE_VITEST" a.test.ts "$own"; fi) > "$WORK/out" 2> "$WORK/err"; r=$?
      [ "$r" = 0 ] && ! grep -q 'must not conflict' "$WORK/out" "$WORK/err"; check "real vitest $version runs with the caller's own maximum ($own)" $? "rc=$r $(tail -n 8 "$WORK/out") $(cat "$WORK/err")"
    done
    ps_left="$(pgrep -f "vitest.*$d" || true)"
    [ -z "$ps_left" ]; check "real vitest $version leaves no process behind" $? "$ps_left"
  done
  # Premise of the minimum worker count: vitest 2.x refuses a lone --maxWorkers (its default minimum is above it), run
  # directly so that safe-run's own minimum in the environment does not hide it.
  if [ -n "${REAL_PKG[2.1]:-}" ]; then
    pkg="${REAL_PKG[2.1]}"; d="$WORK/real-2.1.9"
    (cd "$d" && node "$pkg/node_modules/vitest/vitest.mjs" run --maxWorkers=2 a.test.ts) > "$WORK/out" 2>&1
    grep -q 'must not conflict' "$WORK/out"; check "premise: real vitest 2.x rejects a lone --maxWorkers=2, which is why safe-vitest also sets the minimum" $? "$(head -n 12 "$WORK/out")"
  fi
fi

echo; echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
