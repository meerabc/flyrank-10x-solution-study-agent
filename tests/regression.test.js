// Regression tests for the bug fixes in this iteration. Each test maps to a
// concrete bug from the Phase 0 audit; see git history and BUILDLOG.md.
//
// Tests are self-sufficient (no .env needed) and run against the same SQLite
// file as the dev server; they create uniquely-keyed rows and never modify
// rows they did not create.

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-not-for-production';
process.env.AUTH_RATE_LIMIT_MAX = process.env.AUTH_RATE_LIMIT_MAX || '100';

const { test } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const crypto = require('crypto');
const app = require('../src/app');
const db = require('../src/config/db');
const materialModel = require('../src/models/material.model');
const conceptModel = require('../src/models/concept.model');
const questionModel = require('../src/models/question.model');
const rateLimit = require('../src/middleware/rate-limit');

async function registerUser(label) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email: `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`, password: 'password123' });
  assert.strictEqual(res.status, 201, `register failed: ${JSON.stringify(res.body)}`);
  return res.body.token;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

test('a user cannot log answers against another user\'s material (IDOR fix)', async () => {
  const attackerToken = await registerUser('idor-attacker');
  const ownerToken = await registerUser('idor-owner');
  // registerUser always registers the most recent user, so this is the owner.
  const owner = db.prepare('SELECT id FROM users ORDER BY id DESC').get();

  const materialId = materialModel.createMaterial({
    userId: owner.id,
    fileName: 'owned.pdf',
    fileHash: sha256(Buffer.from('idor test file')),
    fileType: 'pdf',
  });
  materialModel.updateStatus(materialId, 'done');
  const conceptId = conceptModel.saveConcept({
    materialId,
    sourceLocation: 'page 1',
    conceptText: 'Backpropagation computes gradients of the loss with respect to each weight.',
    confidence: 'high',
  });
  const questionId = questionModel.saveQuestion({
    conceptId,
    questionText: 'What does backpropagation compute?',
    answerText: 'Gradients of the loss with respect to each weight.',
    questionType: 'recall',
  });

  const attackerRes = await request(app)
    .post(`/api/materials/${materialId}/answers`)
    .set('Authorization', `Bearer ${attackerToken}`)
    .send({ questionId, wasCorrect: false });
  assert.strictEqual(attackerRes.status, 404, 'attacker must not log answers on another user\'s material');

  const attackerQuiz = await request(app)
    .get(`/api/materials/${materialId}/quiz`)
    .set('Authorization', `Bearer ${attackerToken}`);
  assert.strictEqual(attackerQuiz.status, 404, 'attacker must not fetch another user\'s quiz');

  const ownerRes = await request(app)
    .post(`/api/materials/${materialId}/answers`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ questionId, wasCorrect: false });
  assert.strictEqual(ownerRes.status, 201, 'owner can still log answers');
});

test('uploading a file that is already processing returns the in-flight material instead of starting a second job', async () => {
  const token = await registerUser('dedup');
  // Unique content per run: the dev database persists between test runs, and
  // the dedup check must apply to this run's hash only.
  const content = Buffer.from(`%PDF-1.4 dedup test content ${Date.now()}`);
  const hash = sha256(content);

  const existingId = materialModel.createMaterial({
    userId: db.prepare('SELECT id FROM users ORDER BY id DESC').get().id,
    fileName: 'dedup.pdf',
    fileHash: hash,
    fileType: 'pdf',
  });
  materialModel.updateStatus(existingId, 'processing');

  const res = await request(app)
    .post('/api/materials')
    .set('Authorization', `Bearer ${token}`)
    .send({ fileName: 'dedup.pdf', fileData: content.toString('base64') });

  assert.strictEqual(res.status, 202);
  assert.strictEqual(res.body.alreadyProcessing, true, 'response must flag the in-flight job');
  assert.strictEqual(res.body.materialId, existingId, 'must point at the existing material, not create a new one');

  const rows = db.prepare('SELECT id FROM materials WHERE file_hash = ?').all(hash);
  assert.strictEqual(rows.length, 1, 'no duplicate row may be created for the same content');
});

test('re-uploading a failed file reuses its row and clears the partial results', async () => {
  const token = await registerUser('reuse');
  const content = Buffer.from('%PDF-1.4 failed reuse test content');
  const hash = sha256(content);
  const userId = db.prepare('SELECT id FROM users ORDER BY id DESC').get().id;

  const failedId = materialModel.createMaterial({ userId, fileName: 'retry.pdf', fileHash: hash, fileType: 'pdf' });
  const conceptId = conceptModel.saveConcept({
    materialId: failedId,
    sourceLocation: 'page 1',
    conceptText: 'Partial concept left behind by the failed run.',
    confidence: 'high',
  });
  questionModel.saveQuestion({
    conceptId,
    questionText: 'Stale question from the failed run.',
    answerText: 'Stale answer.',
    questionType: 'recall',
  });
  materialModel.updateStatus(failedId, 'failed');

  const res = await request(app)
    .post('/api/materials')
    .set('Authorization', `Bearer ${token}`)
    .send({ fileName: 'retry.pdf', fileData: content.toString('base64') });

  assert.strictEqual(res.status, 202);
  assert.strictEqual(res.body.materialId, failedId, 'the failed row must be reused, not duplicated');
  assert.strictEqual(res.body.status, 'processing');

  const concepts = db.prepare('SELECT id FROM concepts WHERE material_id = ?').all(failedId);
  assert.strictEqual(concepts.length, 0, 'partial results of the failed run must be cleared before retry');
});

test('quiz ordering is deterministic for a fresh user and puts a newly-wrong concept first', async () => {
  const token = await registerUser('ordering');
  const userId = db.prepare('SELECT id FROM users ORDER BY id DESC').get().id;
  const materialId = materialModel.createMaterial({
    userId,
    fileName: 'ordering.pdf',
    fileHash: sha256(Buffer.from(`ordering ${Date.now()}`)),
    fileType: 'pdf',
  });
  materialModel.updateStatus(materialId, 'done');

  const questionIds = [];
  for (let i = 0; i < 3; i++) {
    const conceptId = conceptModel.saveConcept({
      materialId,
      sourceLocation: `page ${i + 1}`,
      conceptText: `Concept ${i + 1}: unique content for ordering test ${i}.`,
      confidence: 'high',
    });
    questionIds.push(questionModel.saveQuestion({
      conceptId,
      questionText: `Question about concept ${i + 1}?`,
      answerText: `Answer ${i + 1}.`,
      questionType: 'recall',
    }));
  }

  const first = await request(app).get(`/api/materials/${materialId}/quiz`).set('Authorization', `Bearer ${token}`);
  const second = await request(app).get(`/api/materials/${materialId}/quiz`).set('Authorization', `Bearer ${token}`);
  assert.strictEqual(first.status, 200);
  const order1 = first.body.questions.map((q) => q.questionId);
  const order2 = second.body.questions.map((q) => q.questionId);
  assert.deepStrictEqual(order1, questionIds, 'fresh user gets document order');
  assert.deepStrictEqual(order1, order2, 'order is stable across repeated calls');

  await request(app)
    .post(`/api/materials/${materialId}/answers`)
    .set('Authorization', `Bearer ${token}`)
    .send({ questionId: questionIds[2], wasCorrect: false });

  const afterWrong = await request(app).get(`/api/materials/${materialId}/quiz`).set('Authorization', `Bearer ${token}`);
  assert.strictEqual(afterWrong.body.questions[0].questionId, questionIds[2], 'newly-wrong concept ranks first');

  await request(app)
    .post(`/api/materials/${materialId}/answers`)
    .set('Authorization', `Bearer ${token}`)
    .send({ questionId: questionIds[0], wasCorrect: true });

  const afterCorrect = await request(app).get(`/api/materials/${materialId}/quiz`).set('Authorization', `Bearer ${token}`);
  const finalOrder = afterCorrect.body.questions.map((q) => q.questionId);
  assert.deepStrictEqual(finalOrder, [questionIds[2], questionIds[1], questionIds[0]],
    'wrong first, never-attempted next, answered-correct last');
});

test('upload rejects file content whose magic bytes do not match the extension', async () => {
  const token = await registerUser('magic');
  const res = await request(app)
    .post('/api/materials')
    .set('Authorization', `Bearer ${token}`)
    .send({ fileName: 'notes.pdf', fileData: Buffer.from('this is definitely not a pdf file').toString('base64') });
  assert.strictEqual(res.status, 400);
  assert.match(res.body.error, /does not look like a PDF/i);
});

test('orphaned processing rows are swept as failed', () => {
  const userId = db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)')
    .run(`sweep-${Date.now()}@example.com`, 'x').lastInsertRowid;
  const materialId = materialModel.createMaterial({
    userId,
    fileName: 'stuck.pdf',
    fileHash: sha256(Buffer.from(`sweep ${Date.now()}`)),
    fileType: 'pdf',
  });
  materialModel.updateStatus(materialId, 'processing');

  const swept = materialModel.sweepOrphanedProcessing();
  assert.ok(swept >= 1, 'sweep must report the rows it swept');
  assert.strictEqual(materialModel.getMaterialById(materialId, userId).status, 'failed');
});

test('auth endpoints are rate limited per IP', async () => {
  rateLimit.resetForTests();
  process.env.AUTH_RATE_LIMIT_MAX = '3';

  for (let i = 0; i < 3; i++) {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: `ratelimit-${Date.now()}-${i}@example.com`, password: 'password123' });
    assert.notStrictEqual(res.status, 429, `request ${i + 1} must pass before the limit`);
  }

  const over = await request(app)
    .post('/api/auth/register')
    .send({ email: `ratelimit-${Date.now()}-over@example.com`, password: 'password123' });
  assert.strictEqual(over.status, 429, 'request over the limit must be rejected');

  process.env.AUTH_RATE_LIMIT_MAX = '100';
  rateLimit.resetForTests();
});
