/**
 * Reproducible retrieval evaluation.
 *
 * Usage:  npm run eval -- eval/golden/<name>.golden.json
 *
 * Golden-file format (built by scripts/build-golden-draft.js, then verified by
 * a human — labels are never used unverified):
 * {
 *   "docPath": "eval/fixtures/smoke-doc.pdf",
 *   "unitType": "pdf",
 *   "questions": [ { "q": "...", "goldLocations": ["page 3"] }, ... ]
 * }
 *
 * For every (chunking strategy x retrieval method) variant, this script
 * ingests the document, chunks it, builds the index once, and evaluates each
 * question against gold page labels. Metrics: hit@k (a top-k chunk covers at
 * least one gold page), MRR (1/rank of the first covering chunk), and binary
 * nDCG@5. Retrieval latency is measured per query, including the query
 * embedding for dense/hybrid (that is what a live /ask call pays).
 *
 * Everything is deterministic: chunkers are pure functions, embeddings come
 * from a fixed local model (all-MiniLM-L6-v2), no LLM is involved. Run it
 * twice and the numbers must match apart from timing.
 */

const fs = require('fs');
const path = require('path');
const { ingestPdf } = require('../src/services/ingest-pdf.service');
const { ingestPptx } = require('../src/services/ingest-pptx.service');
const { chunkUnits } = require('../src/services/chunking.service');
const bm25 = require('../src/services/bm25.service');
const embeddings = require('../src/services/embedding.service');

const STRATEGIES = ['page', 'window-2', 'char-500'];
const RETRIEVERS = ['bm25', 'dense', 'hybrid'];
const KS = [1, 3, 5];
const RRF_K = 60;       // same constant as src/services/retrieval.service.js
const RRF_DEPTH = 10;   // same effective depth as an /ask call with k=5
const NDCG_K = 5;

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function coversGold(chunkUnitLocations, goldSet) {
  return chunkUnitLocations.some((loc) => goldSet.has(loc));
}

function rrfFuse(bm25Ids, denseIds) {
  const scores = new Map();
  bm25Ids.forEach((id, i) => scores.set(id, (scores.get(id) || 0) + 1 / (RRF_K + i + 1)));
  denseIds.forEach((id, i) => scores.set(id, (scores.get(id) || 0) + 1 / (RRF_K + i + 1)));
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function ndcgAtK(rankedRelevance, k) {
  // Textbook binary nDCG: the ideal ranking places the same relevance mass
  // (however many chunks cover the gold pages) as high as possible. With
  // overlapping chunking strategies several chunks can cover one gold page,
  // so the ideal must come from the relevance vector itself, or nDCG could
  // exceed 1.
  const dcg = rankedRelevance.slice(0, k).reduce((s, rel, i) => s + rel / Math.log2(i + 2), 0);
  const ideal = [...rankedRelevance]
    .sort((a, b) => b - a)
    .slice(0, k)
    .reduce((s, rel, i) => s + rel / Math.log2(i + 2), 0);
  return ideal === 0 ? 0 : dcg / ideal;
}

async function ingest(docPath, unitType) {
  if (unitType === 'pdf') {
    const result = await ingestPdf(docPath);
    return result.pages.map((p) => ({ location: `page ${p.pageNumber}`, text: p.text }));
  }
  if (unitType === 'pptx') {
    const result = await ingestPptx(docPath);
    return result.slides.map((s) => ({ location: `slide ${s.slideNumber}`, text: s.text }));
  }
  throw new Error(`unitType must be pdf or pptx, got: ${unitType}`);
}

async function evaluateVariant(units, chunks, questions, retriever, vectors) {
  const index = bm25.buildIndex(chunks.map((c, i) => ({ id: i, text: c.text })));

  const hits = { 1: [], 3: [], 5: [] };
  const rr = [];
  const ndcg = [];
  const latencies = [];

  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi];
    const gold = new Set(q.goldLocations);
    const t0 = Date.now();

    let rankedIdx;
    if (retriever === 'bm25') {
      rankedIdx = bm25.search(index, q.q, chunks.length).map((r) => r.doc.id);
    } else {
      const qVec = await embeddings.embedText(q.q); // counted in latency, like a live ask
      const denseRanked = vectors
        .map((v, i) => ({ i, s: dot(v, qVec) }))
        .sort((a, b) => b.s - a.s)
        .map((r) => r.i);
      if (retriever === 'dense') {
        rankedIdx = denseRanked;
      } else {
        const bm25Ranked = bm25.search(index, q.q, RRF_DEPTH).map((r) => r.doc.id);
        rankedIdx = rrfFuse(bm25Ranked, denseRanked.slice(0, RRF_DEPTH));
      }
    }
    latencies.push(Date.now() - t0);

    const relevance = rankedIdx.map((idx) => (coversGold(chunks[idx].unitLocations, gold) ? 1 : 0));
    for (const k of KS) {
      hits[k].push(relevance.slice(0, k).some((r) => r === 1) ? 1 : 0);
    }
    const firstHit = relevance.indexOf(1);
    rr.push(firstHit === -1 ? 0 : 1 / (firstHit + 1));
    ndcg.push(ndcgAtK(relevance, NDCG_K));
  }

  const mean = (arr) => arr.reduce((s, v) => s + v, 0) / arr.length;
  return {
    hitAt1: mean(hits[1]),
    hitAt3: mean(hits[3]),
    hitAt5: mean(hits[5]),
    mrr: mean(rr),
    ndcgAt5: mean(ndcg),
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP95Ms: percentile(latencies, 0.95),
  };
}

async function main() {
  const goldenPath = process.argv[2];
  if (!goldenPath || !fs.existsSync(goldenPath)) {
    console.error('Usage: npm run eval -- eval/golden/<name>.golden.json');
    process.exit(1);
  }
  const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'));
  const docPath = path.resolve(path.dirname(goldenPath), golden.docPath);
  if (!fs.existsSync(docPath)) {
    console.error(`Document not found: ${docPath}`);
    process.exit(1);
  }

  const t0 = Date.now();
  const units = await ingest(docPath, golden.unitType);
  console.log(`Doc: ${path.basename(docPath)} | ${units.length} units | ${golden.questions.length} questions`);
  console.log(`Embedding model: ${embeddings.MODEL_ID} (local, deterministic) | RRF k=${RRF_K}, depth=${RRF_DEPTH}`);
  console.log('');

  const results = [];
  for (const strategy of STRATEGIES) {
    const chunks = chunkUnits(units, strategy);
    const tEmbed = Date.now();
    const vectors = await embeddings.embedBatch(chunks.map((c) => c.text));
    const embedMs = Date.now() - tEmbed;
    for (const retriever of RETRIEVERS) {
      const metrics = await evaluateVariant(units, chunks, golden.questions, retriever, vectors);
      results.push({
        strategy,
        retriever,
        chunks: chunks.length,
        indexEmbedMs: embedMs,
        ...metrics,
      });
      console.log(`evaluated ${strategy} x ${retriever}`);
    }
  }

  const out = {
    evaluatedAt: new Date().toISOString(),
    goldenFile: path.basename(goldenPath),
    docPath: path.basename(docPath),
    units: units.length,
    questions: golden.questions.length,
    embeddingModel: embeddings.MODEL_ID,
    embeddingDimensions: embeddings.DIMENSIONS,
    rrf: { k: RRF_K, depth: RRF_DEPTH },
    results,
  };

  fs.mkdirSync('results', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  fs.writeFileSync(`results/eval-${stamp}.json`, JSON.stringify(out, null, 2));
  fs.writeFileSync('results/eval-latest.json', JSON.stringify(out, null, 2));

  console.log('');
  console.log(`| Strategy | Retriever | Chunks | Hit@1 | Hit@3 | Hit@5 | MRR | nDCG@5 | p50 ms | p95 ms |`);
  console.log(`|---|---|---|---|---|---|---|---|---|---|`);
  for (const r of results) {
    console.log(
      `| ${r.strategy} | ${r.retriever} | ${r.chunks} | ${r.hitAt1.toFixed(3)} | ${r.hitAt3.toFixed(3)} | ` +
      `${r.hitAt5.toFixed(3)} | ${r.mrr.toFixed(3)} | ${r.ndcgAt5.toFixed(3)} | ${r.latencyP50Ms} | ${r.latencyP95Ms} |`
    );
  }
  console.log('');
  console.log(`Total wall time ${(Date.now() - t0) / 1000}s. Results written to results/eval-latest.json`);
}

main().catch((err) => {
  console.error('EVAL FAILED:', err.message);
  process.exit(1);
});
