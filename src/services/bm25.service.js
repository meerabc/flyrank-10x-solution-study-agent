/**
 * Hand-rolled Okapi BM25 over an in-memory corpus. Written from scratch on
 * purpose: the ranking logic stays inspectable and the project gains no
 * dependency. k1 = 1.5 and b = 0.75 are the standard defaults. IDF uses the
 * Lucene variant, ln(1 + (N - df + 0.5) / (df + 0.5)), which is always
 * positive (the classic Robertson variant can go negative for very common
 * terms).
 */

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'in',
  'is', 'it', 'its', 'of', 'on', 'or', 'should', 'that', 'the', 'their',
  'them', 'then', 'these', 'they', 'this', 'those', 'to', 'was', 'were',
  'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'would',
  'you', 'your',
]);

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function buildIndex(docs) {
  // docs: [{ id, text, ...meta }]
  const docTokens = docs.map((d) => tokenize(d.text));
  const tfMaps = docTokens.map((tokens) => {
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    return tf;
  });
  const docLengths = docTokens.map((t) => t.length);
  const avgLength = docLengths.reduce((s, l) => s + l, 0) / Math.max(docs.length, 1);
  const df = new Map();
  for (const tokens of docTokens) {
    for (const term of new Set(tokens)) df.set(term, (df.get(term) || 0) + 1);
  }
  return { docs, tfMaps, docLengths, avgLength, df, N: docs.length };
}

function idf(index, term) {
  const df = index.df.get(term) || 0;
  return Math.log(1 + (index.N - df + 0.5) / (df + 0.5));
}

function search(index, query, k = 5, { k1 = 1.5, b = 0.75 } = {}) {
  const queryTerms = tokenize(query);
  const scored = [];

  for (let i = 0; i < index.N; i++) {
    const tfMap = index.tfMaps[i];
    const norm = index.docLengths[i] / (index.avgLength || 1);
    let docScore = 0;
    let matchedTerms = 0;
    for (const term of queryTerms) {
      const tf = tfMap.get(term) || 0;
      if (tf === 0) continue;
      matchedTerms += 1;
      docScore += idf(index, term) * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * norm)));
    }
    if (matchedTerms > 0) scored.push({ doc: index.docs[i], score: docScore, matchedTerms });
  }

  scored.sort((a, b2) => b2.score - a.score);
  return scored.slice(0, k);
}

module.exports = { tokenize, buildIndex, search };
