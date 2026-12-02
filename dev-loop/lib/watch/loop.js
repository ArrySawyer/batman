// The poll loop. Quiet by design: it prints only when something changed (then exits 0), when something new is wrong
// (a PR it cannot read, a thread it cannot see all of), when it has failed (exit 3) or when it is time to be re-armed
// (exit 4), so whoever runs it is woken only for news.
import { diffPr, record, summarise } from './diff.js';
import { loadState, saveState } from './store.js';
import { oneLine } from './text.js';

export const EXIT = Object.freeze({ CHANGE: 0, CONFIG: 2, FAILURE: 3, REARM: 4 });
export const MAX_FAILURES = 3;

// `source.snapshot(ref)` reads one PR (see reader.js). `io.stdout(text)` prints (it may return a promise, which is
// awaited: the state is saved only once the text is out) and `io.stderr(text)` warns. `now` is in ms, `sleep` takes ms.
export async function watchLoop({ config, source, statePath, intervalSec, maxRuntimeMin, once = false, baseline = false, io, now, sleep, redact = (s) => s }) {
  const saved = loadState(statePath, io.stderr);
  let forceBaseline = baseline || saved === null;
  let prs = saved?.prs ?? {};
  const deadline = now() + maxRuntimeMin * 60_000;
  const wanted = new Set(config.refs.map((r) => r.key));
  const streaks = new Map(); // PR key -> consecutive polls it could not be read
  const told = new Set(); // notes already printed
  let allFailed = 0; // consecutive polls in which no PR could be read

  for (;;) {
    const snaps = [];
    const errors = [];
    for (const ref of config.refs) {
      try {
        snaps.push(await source.snapshot(ref));
        streaks.delete(ref.key);
      } catch (err) {
        const message = oneLine(redact(err?.message ?? String(err)), 300);
        errors.push(`${ref.key}: ${message}`);
        const streak = (streaks.get(ref.key) ?? 0) + 1;
        streaks.set(ref.key, streak);
        // Once per streak: a PR that stays unreadable is said once, and again if it recovers and fails anew.
        if (streak === 1) await io.stdout(`pr-watch: could not read ${ref.key}: ${message}\n`);
      }
    }

    const stamp = new Date(now()).toISOString();
    // A PR that could not be read keeps its record, a --baseline poll included.
    const next = Object.fromEntries(Object.entries(prs).filter(([key]) => wanted.has(key)));
    const changes = [];
    const notes = [];
    for (const snap of snaps) {
      for (const note of snap.notes ?? []) if (!told.has(note)) notes.push(note);
      const prev = forceBaseline ? null : next[snap.key];
      // A PR with no record yet (first run, or newly added to the config) is baselined silently.
      if (!prev) next[snap.key] = record(snap);
      else {
        const diff = diffPr(prev, snap, config, stamp);
        changes.push(...diff.changes);
        next[snap.key] = diff.next;
      }
    }
    forceBaseline = false;
    for (const note of notes) told.add(note);

    if (changes.length > 0) {
      await io.stdout(summarise(changes, stamp, notes));
      // After the summary is out, so a crash in between replays the change instead of losing it.
      saveState(statePath, next);
      return EXIT.CHANGE;
    }
    if (notes.length > 0) await io.stdout(notes.map((n) => `pr-watch: note: ${oneLine(n, 300)}\n`).join(''));
    if (JSON.stringify(next) !== JSON.stringify(prs)) saveState(statePath, next);
    prs = next;

    allFailed = snaps.length === 0 ? allFailed + 1 : 0;
    if (allFailed > 0 && (once || allFailed >= MAX_FAILURES)) {
      await io.stdout(`pr-watch: ERROR: ${once ? 'the poll failed' : `${allFailed} polls in a row failed`}; not watching. ${errors.join('; ')}\n`);
      return EXIT.FAILURE;
    }
    if (once) return EXIT.CHANGE;
    const remaining = deadline - now();
    if (remaining <= 0) {
      await io.stdout('rearm: no change\n');
      return EXIT.REARM;
    }
    await sleep(Math.min(intervalSec * 1000, remaining));
  }
}
