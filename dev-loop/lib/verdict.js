const VERDICT_RE = /^VERDICT:\s*(PASS|FAIL)\s*$/i;
const HEADING_RE = /^(Blocking|Nits)\s*:?$/i;
const BULLET_RE = /^\s*[-*]\s+(.*)$/;
const ITEM_RE = /^\[([A-Z][A-Z0-9]*-\d+)\]\s*(.+)$/;
const NONE_RE = /^(none|nothing|n\/a)\.?$/i;
const FENCE_RE = /^\s*```[\w-]*\s*$/;
const EMPTY_BLOCKING = 'empty Blocking list; write "- None" when there are no blocking findings';

function invalid(error) {
  return { verdict: 'INVALID', error, blocking: [], nits: [] };
}

function clean(line) {
  return line.trim().replace(/^#+\s*/, '').replace(/[*_`]/g, '').trim();
}

export function parseVerdict(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let start = -1;
  let verdict = null;
  let count = 0;
  lines.forEach((line, i) => {
    const m = VERDICT_RE.exec(clean(line));
    if (m) {
      count += 1;
      start = i;
      verdict = m[1].toUpperCase();
    }
  });
  if (start < 0) return invalid('no VERDICT: PASS|FAIL line');
  if (count > 1) return invalid(`${count} VERDICT lines; a review has exactly one`);

  const lists = {};
  let current = null;
  let open = false;
  let seen = false;
  let last = null;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || FENCE_RE.test(line)) {
      if (seen) open = false;
      last = null;
      continue;
    }
    const heading = HEADING_RE.exec(clean(line));
    if (heading) {
      if (current === 'blocking' && !seen) return invalid(EMPTY_BLOCKING);
      current = heading[1].toLowerCase();
      if (lists[current]) return invalid(`duplicate ${heading[1]} list`);
      lists[current] = [];
      open = true;
      seen = false;
      last = null;
      continue;
    }
    if (!current) return invalid(`unexpected line before the Blocking list: "${line.trim()}"`);
    if (!open) return invalid(`unexpected line after the ${current} list: "${line.trim()}"`);
    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      const body = bullet[1].trim();
      if (NONE_RE.test(body)) {
        if (seen) return invalid(`"${body}" mixed with other entries in the ${current} list`);
        seen = true;
        last = null;
        continue;
      }
      const item = ITEM_RE.exec(body);
      if (!item) return invalid(`finding without an [ID]: "${body}"`);
      if (seen && !last && lists[current].length === 0) return invalid(`finding after "None" in the ${current} list`);
      seen = true;
      last = { id: item[1], text: item[2].trim() };
      lists[current].push(last);
      continue;
    }
    if (last && /^\s+\S/.test(line)) {
      last.text = `${last.text} ${line.trim()}`;
      continue;
    }
    return invalid(`unexpected line in the ${current} list: "${line.trim()}"`);
  }

  if (current === 'blocking' && !seen) return invalid(EMPTY_BLOCKING);
  if (!lists.blocking) return invalid('missing Blocking list');
  if (!lists.nits) return invalid('missing Nits list');
  return checkConsistency({ verdict, blocking: lists.blocking, nits: lists.nits });
}

function checkConsistency(review) {
  const ids = [...review.blocking, ...review.nits].map((f) => f.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) return invalid(`duplicate finding ID ${dup}`);
  if (review.verdict === 'PASS' && review.blocking.length > 0) return invalid('PASS with blocking findings');
  if (review.verdict === 'FAIL' && review.blocking.length === 0) return invalid('FAIL with no blocking findings');
  return review;
}
