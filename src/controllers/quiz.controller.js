const materialModel = require('../models/material.model');
const questionModel = require('../models/question.model');
const retrievalService = require('../services/retrieval.service');

function getQuiz(req, res) {
  const material = materialModel.getMaterialById(req.params.id, req.userId);
  if (!material) {
    return res.status(404).json({ error: 'Material not found' });
  }

  if (material.status !== 'done') {
    return res.status(409).json({ error: `Material is not ready, status: ${material.status}` });
  }

  const count = Math.min(Math.max(parseInt(req.query.count, 10) || 5, 1), 50);
  const weakConcepts = questionModel.getWeakConcepts(material.id, req.userId, count);

  // Fetch all questions once and index them by concept, instead of re-querying
  // per weak concept (the old N+1 pattern).
  const firstQuestionByConcept = new Map();
  for (const q of questionModel.getQuestionsForMaterial(material.id)) {
    if (!firstQuestionByConcept.has(q.concept_id)) {
      firstQuestionByConcept.set(q.concept_id, q);
    }
  }

  const questions = weakConcepts
    .map((weak) => {
      const q = firstQuestionByConcept.get(weak.concept_id);
      if (!q) return null;
      return { questionId: q.id, conceptId: q.concept_id, questionText: q.question_text, questionType: q.question_type };
    })
    .filter(Boolean);

  res.json({ materialId: material.id, questions });
}

function submitAnswer(req, res) {
  const { questionId, wasCorrect } = req.body;

  if (typeof questionId !== 'number' || typeof wasCorrect !== 'boolean') {
    return res.status(400).json({ error: 'questionId (number) and wasCorrect (boolean) are required' });
  }

  // Ownership check first: material IDs are sequential integers, so without
  // this check any authenticated user could log answers against another
  // user's material (and pollute its concept stats).
  const material = materialModel.getMaterialById(req.params.id, req.userId);
  if (!material) {
    return res.status(404).json({ error: 'Material not found' });
  }

  const materialQuestions = questionModel.getQuestionsForMaterial(material.id);
  const question = materialQuestions.find((q) => q.id === questionId);

  if (!question) {
    return res.status(404).json({ error: 'Question not found for this material' });
  }

  questionModel.logAnswer({
    questionId,
    conceptId: question.concept_id,
    userId: req.userId,
    wasCorrect,
  });

  res.status(201).json({ recorded: true });
}

/**
 * Hybrid retrieval (BM25 + dense embeddings, RRF-fused) over a material's
 * chunks. The response includes the intermediate rankings so a client can
 * show the reasoning, not just the final passages.
 */
async function ask(req, res) {
  const material = materialModel.getMaterialById(req.params.id, req.userId);
  if (!material) {
    return res.status(404).json({ error: 'Material not found' });
  }

  if (material.status !== 'done') {
    return res.status(409).json({ error: `Material is not ready, status: ${material.status}` });
  }

  const query = typeof req.body.query === 'string' ? req.body.query.trim() : '';
  if (!query) {
    return res.status(400).json({ error: 'query (string) is required' });
  }

  const k = Math.min(Math.max(parseInt(req.body.k, 10) || 5, 1), 20);

  try {
    const out = await retrievalService.searchMaterial(material.id, query, k);
    res.json({ materialId: material.id, query, k, ...out });
  } catch (err) {
    if (err && err.code === 'NOT_INDEXED') {
      return res.status(409).json({ error: err.message, notIndexed: true });
    }
    throw err;
  }
}

module.exports = { getQuiz, submitAnswer, ask };
