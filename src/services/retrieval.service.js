/**
 * Retrieval over a material's chunks: BM25 (sparse) + local dense embeddings,
 * fused with Reciprocal Rank Fusion. RRF combines ranked lists as
 * score(d) = sum over lists of 1/(RRF_K + rank(d)) with ranks starting at 1;
 * it needs no score calibration between the two signals, which is why it is
 * the standard simple hybrid-search baseline.
 *
 * Index lifecycle:
 * - processFile saves the raw page chunks right after ingestion
 * - after a material reaches status 'done', buildIndex derives the configured
 *   strategy's chunks and embeds them (persisted in the chunks table)
 * - ask() backfills embeddings lazily if they are missing, and throws a
 *   NOT_INDEXED error when only the LLM ran (materials processed before the
 *   retrieval upgrade) — the client is told to re-upload the same file, which
 *   rebuilds the index from the uploaded bytes without any LLM calls.
 */

const chunkModel = require('../models/chunk.model');
const bm25 = require('./bm25.service');
const embeddings = require('./embedding.service');
const { chunkUnits } = require('./chunking.service');

const RRF_K = 60;
const DEFAULT_STRATEGY = process.env.CHUNK_STRATEGY || 'page';

function dotProduct(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

class NotIndexedError extends Error {
  constructor(message) {
    super(message);
    this.code = 'NOT_INDEXED';
  }
}

/**
 * Derives the strategy's chunks from the stored page chunks and embeds them.
 * Returns false when the material has no stored page chunks (nothing to index).
 */
async function buildIndex(materialId, strategy = DEFAULT_STRATEGY) {
  const pageChunks = chunkModel.getChunks(materialId, 'page');
  if (pageChunks.length === 0) return false;

  const units = pageChunks.map((c) => ({ location: c.location, text: c.text }));
  const derived = chunkUnits(units, strategy);
  chunkModel.replaceChunks(materialId, strategy, derived);
  await embedChunks(chunkModel.getChunks(materialId, strategy));
  return true;
}

/** Embeds any chunk rows that do not have a stored vector yet. */
async function embedChunks(chunks) {
  const missing = chunks.filter((c) => !c.embedding);
  if (missing.length === 0) return;
  const vectors = await embeddings.embedBatch(missing.map((c) => c.text));
  missing.forEach((c, i) => {
    c.embedding = vectors[i];
    chunkModel.saveEmbedding(c.id, vectors[i]);
  });
}

/**
 * Hybrid search: returns the fused top-k plus the intermediate BM25 and dense
 * rankings, so callers can show the reasoning, not just the final answer.
 */
async function searchMaterial(materialId, query, k = 5, { strategy = DEFAULT_STRATEGY } = {}) {
  if (!chunkModel.hasChunks(materialId, strategy)) {
    if (!chunkModel.hasChunks(materialId, 'page')) {
      throw new NotIndexedError(
        'This material has no stored page text. Re-upload the same file to enable search.'
      );
    }
    await buildIndex(materialId, strategy);
  }

  const chunks = chunkModel.getChunks(materialId, strategy);
  await embedChunks(chunks);

  // Sparse: BM25 over all chunk texts.
  const index = bm25.buildIndex(chunks.map((c) => ({ id: c.id, text: c.text })));
  const bm25Ranked = bm25.search(index, query, Math.max(k, 10))
    .map((r, i) => ({ chunkId: r.doc.id, bm25Score: r.score, bm25Rank: i + 1 }));

  // Dense: query vector vs stored chunk vectors (normalized -> dot = cosine).
  const queryVector = await embeddings.embedText(query);
  const denseScored = chunks
    .map((c) => ({ chunkId: c.id, denseScore: dotProduct(queryVector, chunkModel.bytesToVector(c.embedding)) }))
    .sort((a, b) => b.denseScore - a.denseScore)
    .slice(0, Math.max(k, 10))
    .map((r, i) => ({ ...r, denseRank: i + 1 }));

  // Reciprocal Rank Fusion over both ranked lists. Entries are get-or-created
  // so a chunk ranked by both lists carries both source ranks.
  const fused = new Map();
  function entryFor(chunkId) {
    let entry = fused.get(chunkId);
    if (!entry) {
      entry = { chunkId, rrfScore: 0, bm25Rank: null, bm25Score: null, denseRank: null, denseScore: null };
      fused.set(chunkId, entry);
    }
    return entry;
  }
  for (const r of bm25Ranked) {
    const entry = entryFor(r.chunkId);
    entry.rrfScore += 1 / (RRF_K + r.bm25Rank);
    entry.bm25Rank = r.bm25Rank;
    entry.bm25Score = r.bm25Score;
  }
  for (const r of denseScored) {
    const entry = entryFor(r.chunkId);
    entry.rrfScore += 1 / (RRF_K + r.denseRank);
    entry.denseRank = r.denseRank;
    entry.denseScore = r.denseScore;
  }

  const fusedRanked = [...fused.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, k)
    .map((entry, i) => {
      const chunk = chunks.find((c) => c.id === entry.chunkId);
      return {
        rank: i + 1,
        chunkId: entry.chunkId,
        location: chunk.location,
        text: chunk.text,
        rrfScore: Number(entry.rrfScore.toFixed(6)),
        bm25Rank: entry.bm25Rank,
        bm25Score: entry.bm25Score === null ? null : Number(entry.bm25Score.toFixed(4)),
        denseRank: entry.denseRank,
        denseScore: entry.denseScore === null ? null : Number(entry.denseScore.toFixed(4)),
      };
    });

  return {
    results: fusedRanked,
    intermediate: {
      strategy,
      chunksIndexed: chunks.length,
      bm25Top: bm25Ranked.slice(0, k).map((r) => ({ rank: r.bm25Rank, chunkId: r.chunkId, score: Number(r.bm25Score.toFixed(4)) })),
      denseTop: denseScored.slice(0, k).map((r) => ({ rank: r.denseRank, chunkId: r.chunkId, score: Number(r.denseScore.toFixed(4)) })),
      embeddingModel: process.env.EMBEDDING_FAKE === '1' ? 'fake-hash-test-mode' : embeddings.MODEL_ID,
      rrfK: RRF_K,
    },
  };
}

module.exports = { searchMaterial, buildIndex, NotIndexedError, DEFAULT_STRATEGY, RRF_K };
