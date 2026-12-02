// Text helpers for anything that prints, or could print, what a PR author or the gateway controls.

// One line of text: whitespace and newlines collapse to single spaces and control characters (ESC included) are
// dropped, as are bidirectional controls and zero-width characters, so a PR-controlled name can never start a line of
// its own, drive the terminal or reorder or hide what is shown. A `limit` cuts by code
// point, never in the middle of a surrogate pair.
export function oneLine(text, limit = 200) {
  const line = String(text ?? '')
    .replace(/[\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();
  const points = [...line];
  return points.length > limit ? `${points.slice(0, limit - 1).join('')}…` : line;
}

// A function that replaces every secret in a text with [redacted]. A secret is looked for as it is, JSON-escaped and
// URL-encoded, because a gateway that echoes a request back may do either.
export function makeScrubber(secrets) {
  const forms = new Set();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret === '') continue;
    const encoded = encodeURIComponent(secret);
    for (const form of [secret, JSON.stringify(secret).slice(1, -1), encoded, encoded.replace(/%20/g, '+'), encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())]) forms.add(form);
  }
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return (text) => ordered.reduce((out, form) => out.split(form).join('[redacted]'), String(text));
}
