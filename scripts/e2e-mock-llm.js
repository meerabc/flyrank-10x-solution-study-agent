/**
 * End-to-end pipeline check with a mocked LLM: real HTTP upload of a real
 * PDF -> background processing (fake Gemini responses) -> quiz -> hybrid ask.
 * Exercises the full wiring (ingest, chunk storage, background job, index
 * build, retrieval) without a real API key. EMBEDDING_FAKE=1 keeps it offline.
 *
 * Usage: node scripts/e2e-mock-llm.js
 */

process.env.JWT_SECRET = 'e2e-secret-not-for-production';
process.env.EMBEDDING_FAKE = '1';
process.env.LLM_PACING_MS = '30';
// Run against a throwaway database so e2e never touches the dev database.
process.env.DB_PATH = require('path').join(require('os').tmpdir(), `study-coach-e2e-${process.pid}-${Date.now()}.sqlite`);

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const request = require('supertest');
const app = require('../src/app');
const gemini = require('../src/services/gemini.service');

// Alternating responses: extractConcept then generateQuestion, per unit.
let call = 0;
const responses = [
  'CONCEPT: Neural networks learn by adjusting weights to reduce a loss function.\nCONFIDENCE: high',
  'QUESTION: What does the loss function measure?\nANSWER: The distance between predictions and true labels.\nTYPE: recall',
];
gemini.__setModelForTests({
  async generateContent() {
    const text = responses[call % responses.length];
    call += 1;
    return { response: { text: () => text } };
  },
});

async function main() {
  const docBuffer = fs.readFileSync('eval/fixtures/smoke-doc.pdf');
  const fileData = docBuffer.toString('base64');

  const register = await request(app).post('/api/auth/register')
    .send({ email: `e2e-${Date.now()}@example.com`, password: 'password123' });
  assert.strictEqual(register.status, 201, 'register must succeed');
  const token = register.body.token;
  const auth = { Authorization: `Bearer ${token}` };

  const t0 = Date.now();
  const upload = await request(app).post('/api/materials')
    .set(auth).send({ fileName: 'smoke-doc.pdf', fileData });
  assert.strictEqual(upload.status, 202, `upload must be accepted: ${JSON.stringify(upload.body)}`);
  assert.ok((Date.now() - t0) < 2000, 'upload must respond immediately (background job)');
  const materialId = upload.body.materialId;
  console.log(`upload accepted in ${Date.now() - t0}ms, material ${materialId}`);

  // In-flight dedup: same bytes again must not start a second job.
  const duplicate = await request(app).post('/api/materials')
    .set(auth).send({ fileName: 'smoke-doc.pdf', fileData });
  assert.strictEqual(duplicate.status, 202);
  assert.strictEqual(duplicate.body.alreadyProcessing, true);
  assert.strictEqual(duplicate.body.materialId, materialId);
  console.log('in-flight dedup OK');

  let status = '';
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const poll = await request(app).get(`/api/materials/${materialId}`).set(auth);
    status = poll.body.status;
    if (status === 'done') break;
    assert.notStrictEqual(status, 'failed', `processing failed: ${JSON.stringify(poll.body)}`);
  }
  assert.strictEqual(status, 'done', 'processing must reach done');
  console.log(`processing done (mock LLM), ${call} LLM calls, ${((Date.now() - t0) / 1000).toFixed(1)}s total`);

  const quiz = await request(app).get(`/api/materials/${materialId}/quiz`).set(auth);
  assert.strictEqual(quiz.status, 200);
  assert.ok(quiz.body.questions.length >= 3, `expected questions, got ${quiz.body.questions.length}`);
  console.log(`quiz OK: ${quiz.body.questions.length} questions`);

  const ask = await request(app).post(`/api/materials/${materialId}/ask`)
    .set(auth).send({ query: 'How does backpropagation compute gradients?', k: 2 });
  assert.strictEqual(ask.status, 200, `ask failed: ${JSON.stringify(ask.body)}`);
  assert.match(ask.body.results[0].text, /Backpropagation|chain rule/i, 'top chunk must be the backprop page');
  assert.ok(ask.body.intermediate.denseTop.length > 0);
  console.log(`ask OK: top=page ${ask.body.results[0].location}, dense score ${ask.body.results[0].denseScore}`);

  const cached = await request(app).post('/api/materials')
    .set(auth).send({ fileName: 'smoke-doc.pdf', fileData });
  assert.strictEqual(cached.status, 200);
  assert.strictEqual(cached.body.cached, true);
  assert.strictEqual(cached.body.searchReady, true);
  console.log('cache hit + searchReady OK');

  console.log('\nE2E PIPELINE PASS (mocked LLM, real ingest/chunk/index/retrieval)');
}

main().catch((err) => {
  console.error('E2E FAIL:', err.message);
  process.exit(1);
});
