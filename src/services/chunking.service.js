/**
 * Chunking strategies over the per-page / per-slide units produced by the
 * ingesters. All strategies are deterministic. The evaluation harness compares
 * them on retrieval quality (see scripts/eval.js); the API indexes with the
 * strategy named by CHUNK_STRATEGY (default: page).
 *
 * - page      : one chunk per page/slide (the baseline; also the stored raw form)
 * - window-2  : each chunk covers a page plus the following one, so answers
 *               that span a page boundary are contained in at least one chunk
 * - char-500  : pages are concatenated and split at word boundaries into
 *               ~500-character chunks with ~100 characters of overlap
 */

function chunkByPage(units) {
  return units
    .filter((u) => (u.text || '').trim().length > 0)
    .map((u) => ({ location: u.location, text: u.text.trim(), unitLocations: [u.location] }));
}

function chunkByWindow(units, windowSize = 2) {
  const chunks = [];
  for (let i = 0; i < units.length; i++) {
    const slice = units.slice(i, i + windowSize).filter((u) => (u.text || '').trim().length > 0);
    if (slice.length === 0) continue;
    const text = slice.map((u) => u.text.trim()).join('\n\n');
    const location = slice.length > 1
      ? `${slice[0].location}-${slice[slice.length - 1].location}`
      : slice[0].location;
    chunks.push({ location, text, unitLocations: slice.map((u) => u.location) });
  }
  return chunks;
}

function chunkByCharacters(units, targetChars = 500, overlapChars = 100) {
  const boundaries = []; // { start, end, location } over the concatenated text
  const parts = [];
  let cursor = 0;
  for (const u of units) {
    const text = (u.text || '').trim();
    if (!text) continue;
    if (cursor > 0) {
      parts.push('\n\n');
      cursor += 2;
    }
    const start = cursor;
    parts.push(text);
    cursor += text.length;
    boundaries.push({ start, end: cursor, location: u.location });
  }
  const full = parts.join('');

  const chunks = [];
  let start = 0;
  while (start < full.length) {
    let end = Math.min(start + targetChars, full.length);
    if (end < full.length) {
      // Prefer breaking at a word boundary, but never before 60% of the target.
      const slice = full.slice(start, end);
      const lastSpace = slice.lastIndexOf(' ');
      if (lastSpace > targetChars * 0.6) end = start + lastSpace;
    }
    const text = full.slice(start, end).trim();
    if (text) {
      const covered = boundaries
        .filter((b) => b.start < end && b.end > start)
        .map((b) => b.location);
      chunks.push({ location: covered.join(', '), text, unitLocations: covered });
    }
    if (end >= full.length) break;
    start = Math.max(end - overlapChars, start + 1);
  }
  return chunks;
}

const STRATEGIES = {
  page: chunkByPage,
  'window-2': (units) => chunkByWindow(units, 2),
  'char-500': (units) => chunkByCharacters(units),
};

function chunkUnits(units, strategy = 'page') {
  const fn = STRATEGIES[strategy];
  if (!fn) {
    throw new Error(`Unknown chunking strategy: ${strategy}. Valid strategies: ${Object.keys(STRATEGIES).join(', ')}`);
  }
  return fn(units);
}

module.exports = { chunkUnits, STRATEGY_NAMES: Object.keys(STRATEGIES) };
