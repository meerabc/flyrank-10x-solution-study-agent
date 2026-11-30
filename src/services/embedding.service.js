/**
 * Local dense embeddings via transformers.js (ONNX on CPU). Model:
 * all-MiniLM-L6-v2, 384 dimensions, mean-pooled and L2-normalized, so cosine
 * similarity is a plain dot product. Runs in-process: no API key, no network
 * at query time, and bit-for-bit deterministic for a given model version.
 * The ~23MB quantized model is downloaded once and cached under
 * data/model-cache (volume-mounted, so it survives restarts).
 *
 * EMBEDDING_FAKE=1 swaps in a deterministic hash-based vectorizer so tests
 * can exercise the full retrieval path offline and in CI.
 */

const path = require('path');

const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
const DIMENSIONS = 384;

let extractorPromise = null;

async function getExtractor() {
  if (!extractorPromise) {
    extractorPromise = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      env.cacheDir = path.join(process.cwd(), 'data', 'model-cache');
      return pipeline('feature-extraction', MODEL_ID, { quantized: true });
    })();
  }
  return extractorPromise;
}

function tokenize(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function fakeVector(text) {
  // Deterministic bag-of-token-hashes; shares tokens -> high cosine. Good
  // enough for endpoint tests, never used for real quality numbers.
  const vec = new Float32Array(DIMENSIONS);
  for (const token of tokenize(text)) {
    let h = 2166136261;
    for (let i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    vec[h % DIMENSIONS] += 1;
  }
  let norm = 0;
  for (let i = 0; i < DIMENSIONS; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < DIMENSIONS; i++) vec[i] /= norm;
  return vec;
}

async function embedText(text) {
  if (process.env.EMBEDDING_FAKE === '1') return fakeVector(text);
  const extractor = await getExtractor();
  const out = await extractor(text, { pooling: 'mean', normalize: true });
  return Float32Array.from(out.data);
}

async function embedBatch(texts) {
  if (texts.length === 0) return [];
  if (process.env.EMBEDDING_FAKE === '1') return texts.map(fakeVector);
  const extractor = await getExtractor();
  const out = await extractor(texts, { pooling: 'mean', normalize: true });
  const dim = out.dims[out.dims.length - 1];
  const vectors = [];
  for (let i = 0; i < texts.length; i++) {
    vectors.push(Float32Array.from(out.data.subarray(i * dim, (i + 1) * dim)));
  }
  return vectors;
}

module.exports = { embedText, embedBatch, MODEL_ID, DIMENSIONS };
