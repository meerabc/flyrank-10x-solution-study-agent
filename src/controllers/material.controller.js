const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const materialModel = require('../models/material.model');
const conceptModel = require('../models/concept.model');
const questionModel = require('../models/question.model');
const chunkModel = require('../models/chunk.model');
const { ingestPdf } = require('../services/ingest-pdf.service');
const { ingestPptx } = require('../services/ingest-pptx.service');
const { extractConcept, generateQuestion } = require('../services/gemini.service');
const { chunkUnits } = require('../services/chunking.service');
const retrievalService = require('../services/retrieval.service');

// Pacing between consecutive LLM calls. Gemini's free tier allows 15 requests
// per minute; one call every 10s stays comfortably under it (see BUILDLOG.md).
const PACING_MS = 10000;
const LLM_CALL_TIMEOUT_MS = 120000;

function hashFile(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function findMediaContent(mediaMap, fileName) {
  const key = Object.keys(mediaMap).find((k) => k.endsWith(fileName));
  return key ? mediaMap[key] : null;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(err) {
  if (!err) return false;
  if (err.status === 429) return true;
  return /429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(String(err.message || ''));
}

async function callWithRetry(fn, maxRetries = 4) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimitError(err) || attempt === maxRetries) {
        throw err;
      }
      const retryMatch = err.message.match(/retry(?:Delay)?[:\s]+([\d.]+)\s*s/i);
      const waitSeconds = retryMatch ? parseFloat(retryMatch[1]) + 3 : 20;
      console.log(`Rate limited, waiting ${waitSeconds.toFixed(1)}s before retry ${attempt + 1}/${maxRetries}...`);
      await delay(waitSeconds * 1000);
    }
  }
}

function withTimeout(promise, label, ms = LLM_CALL_TIMEOUT_MS) {
  return Promise.race([
    promise,
    delay(ms).then(() => {
      throw new Error(`${label} timed out after ${ms}ms`);
    }),
  ]);
}

function stripDataUrlPrefix(data) {
  const match = /^data:[^;]+;base64,/.exec(data);
  return match ? data.slice(match[0].length) : data;
}

function contentMatchesExtension(buffer, ext) {
  if (ext === 'pdf') return buffer.subarray(0, 5).toString('latin1') === '%PDF-';
  if (ext === 'pptx') return buffer.subarray(0, 4).toString('latin1') === 'PK\x03\x04';
  return false;
}

async function ingestUnits(filePath, fileType) {
  if (fileType === 'pdf') {
    const result = await ingestPdf(filePath);
    return result.pages.map((p) => ({ location: `page ${p.pageNumber}`, text: p.text, images: [] }));
  }
  if (fileType === 'pptx') {
    const result = await ingestPptx(filePath);
    return result.slides.map((s) => ({
      location: `slide ${s.slideNumber}`,
      text: s.text,
      images: s.mediaNames.map((name) => findMediaContent(result.media, name)).filter(Boolean),
    }));
  }
  return [];
}

async function processFile(materialId, filePath, fileType) {
  const units = await ingestUnits(filePath, fileType);

  // Store the raw page chunks immediately: the search index is derived from
  // these, so changing the chunking strategy never requires re-running the LLM.
  chunkModel.replaceChunks(materialId, 'page', chunkUnits(units, 'page'));

  materialModel.updateProgress(materialId, { unitsDone: 0, unitsTotal: units.length });

  let madeLLMCall = false;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (!unit.text && unit.images.length === 0) {
      materialModel.updateProgress(materialId, { unitsDone: i + 1, unitsTotal: units.length });
      continue;
    }

    // Pace LLM calls: one delay before every call except the first of the job.
    // The final unit adds no trailing delay after its last call.
    if (madeLLMCall) {
      await delay(PACING_MS);
    }

    const extraction = await callWithRetry(() =>
      withTimeout(extractConcept({ text: unit.text, images: unit.images }), 'Concept extraction')
    );
    madeLLMCall = true;

    if (extraction.concept.toLowerCase().includes('insufficient content')) {
      materialModel.updateProgress(materialId, { unitsDone: i + 1, unitsTotal: units.length });
      continue;
    }

    const conceptId = conceptModel.saveConcept({
      materialId,
      sourceLocation: unit.location,
      conceptText: extraction.concept,
      confidence: extraction.confidence,
    });

    await delay(PACING_MS);

    const q = await callWithRetry(() =>
      withTimeout(generateQuestion({ concept: extraction.concept }), 'Question generation')
    );
    if (q.question && q.answer) {
      questionModel.saveQuestion({
        conceptId,
        questionText: q.question,
        answerText: q.answer,
        questionType: q.type,
      });
    }

    materialModel.updateProgress(materialId, { unitsDone: i + 1, unitsTotal: units.length });
  }

  materialModel.updateStatus(materialId, 'done');

  // Build the search index for the configured strategy. Non-fatal: the quiz
  // works without it, and ask() reports a clear error if it is missing.
  try {
    await retrievalService.buildIndex(materialId);
  } catch (err) {
    console.error(`Search index build failed for material ${materialId}:`, err.message);
  }
}

async function upload(req, res) {
  if (!req.body.fileData || !req.body.fileName) {
    return res.status(400).json({ error: 'fileData and fileName are required' });
  }

  const fileName = req.body.fileName;
  const ext = path.extname(fileName).toLowerCase().replace('.', '');
  if (ext !== 'pdf' && ext !== 'pptx') {
    return res.status(400).json({ error: 'Only pdf and pptx files are supported' });
  }

  const buffer = Buffer.from(stripDataUrlPrefix(req.body.fileData), 'base64');
  if (buffer.length === 0) {
    return res.status(400).json({ error: 'fileData is empty or not valid base64 file content' });
  }

  if (!contentMatchesExtension(buffer, ext)) {
    return res.status(400).json({ error: `File content does not look like a ${ext.toUpperCase()} file` });
  }

  const fileHash = hashFile(buffer);

  const cached = materialModel.findByHash(req.userId, fileHash);
  if (cached && cached.status === 'done') {
    let searchReady = true;
    if (!chunkModel.hasChunks(cached.id, 'page')) {
      // Material processed before the retrieval upgrade existed: rebuild the
      // search index from the bytes we just received (ingestion only, no LLM).
      const backfillPath = path.join(__dirname, '..', '..', 'data', `backfill-${cached.id}.${ext}`);
      try {
        fs.writeFileSync(backfillPath, buffer);
        chunkModel.replaceChunks(cached.id, 'page', chunkUnits(await ingestUnits(backfillPath, ext), 'page'));
        await retrievalService.buildIndex(cached.id);
      } catch (err) {
        searchReady = false;
        console.error(`Search index backfill failed for material ${cached.id}:`, err.message);
      } finally {
        fs.unlink(backfillPath, () => {});
      }
    }
    return res.status(200).json({
      materialId: cached.id,
      status: cached.status,
      cached: true,
      searchReady,
      message: 'This exact file was already processed, returning existing results',
    });
  }

  if (cached && cached.status === 'processing') {
    // The same file is already being processed in this account. Do not start
    // a second job for it; point the client at the in-flight material.
    return res.status(202).json({
      materialId: cached.id,
      status: 'processing',
      cached: false,
      alreadyProcessing: true,
      message: 'This exact file is already being processed, poll GET /api/materials/:id for status',
    });
  }

  let materialId;
  if (cached && cached.status === 'failed') {
    // Reprocess in place: clear whatever partial results the failed run left
    // behind, so the retry starts from a clean slate and rows don't accumulate.
    materialModel.deleteMaterialContent(cached.id);
    chunkModel.deleteChunksForMaterial(cached.id);
    materialModel.resetForReprocessing(cached.id, { fileName, fileType: ext });
    materialId = cached.id;
  } else {
    materialId = materialModel.createMaterial({
      userId: req.userId,
      fileName,
      fileHash,
      fileType: ext,
    });
    materialModel.updateStatus(materialId, 'processing');
  }

  const tempPath = path.join(__dirname, '..', '..', 'data', `upload-${materialId}.${ext}`);
  fs.writeFileSync(tempPath, buffer);

  res.status(202).json({
    materialId,
    status: 'processing',
    cached: false,
    message: 'Processing started, poll GET /api/materials/:id for status',
  });

  processFile(materialId, tempPath, ext)
    .catch((err) => {
      console.error(`Background processing failed for material ${materialId}:`, err.message);
      materialModel.deleteMaterialContent(materialId);
      chunkModel.deleteChunksForMaterial(materialId);
      materialModel.updateStatus(materialId, 'failed');
    })
    .finally(() => {
      fs.unlink(tempPath, () => {});
    });
}

function getStatus(req, res) {
  const material = materialModel.getMaterialById(req.params.id, req.userId);
  if (!material) {
    return res.status(404).json({ error: 'Material not found' });
  }
  res.json({
    materialId: material.id,
    status: material.status,
    fileName: material.file_name,
    unitsDone: material.units_done,
    unitsTotal: material.units_total,
  });
}

module.exports = { upload, getStatus };
