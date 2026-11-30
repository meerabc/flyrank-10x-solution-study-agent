// Tests for the retrieval upgrade: chunking strategies, BM25, and the /ask
// endpoint. The endpoint tests run with EMBEDDING_FAKE=1 (deterministic
// hash-based vectors) so they need no network and pass in CI. The real
// embedding model is exercised separately, gated by RUN_MODEL_TESTS=1.

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-not-for-production';
process.env.AUTH_RATE_LIMIT_MAX = process.env.AUTH_RATE_LIMIT_MAX || '100';
process.env.EMBEDDING_FAKE = '1';
// Each test file runs in its own process with its own throwaway database:
// parallel test files must not share state or touch the dev database.
process.env.DB_PATH = require('path').join(require('os').tmpdir(), `study-coach-tests-${process.pid}-${Date.now()}.sqlite`);

const { test } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const crypto = require('crypto');
const app = require('../src/app');
const db = require('../src/config/db');
const materialModel = require('../src/models/material.model');
const chunkModel = require('../src/models/chunk.model');
const { chunkUnits, STRATEGY_NAMES } = require('../src/services/chunking.service');
const bm25 = require('../src/services/bm25.service');

async function registerUser(label) {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email: `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`, password: 'password123' });
  assert.strictEqual(res.status, 201);
  // The register response carries the user's id: never guess it from table
  // ordering — parallel test processes may register users concurrently.
  return { token: res.body.token, userId: res.body.user.id };
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

const SAMPLE_UNITS = [
  { location: 'page 1', text: 'Backpropagation computes the gradient of the loss with respect to every weight in the network.' },
  { location: 'page 2', text: 'Gradient descent updates each weight by subtracting a learning-rate multiple of its gradient.' },
  { location: 'page 3', text: 'A chocolate cake needs flour, sugar, cocoa powder and butter, baked for thirty minutes.' },
];

test('chunking: page strategy keeps one chunk per unit', () => {
  const chunks = chunkUnits(SAMPLE_UNITS, 'page');
  assert.strictEqual(chunks.length, 3);
  assert.deepStrictEqual(chunks.map((c) => c.location), ['page 1', 'page 2', 'page 3']);
  assert.match(chunks[0].text, /Backpropagation/);
});

test('chunking: window-2 covers page pairs so boundary-spanning content survives', () => {
  const chunks = chunkUnits(SAMPLE_UNITS, 'window-2');
  assert.strictEqual(chunks.length, 3, 'n units produce n windows with the last one single');
  assert.strictEqual(chunks[0].location, 'page 1-page 2');
  assert.strictEqual(chunks[2].location, 'page 3');
  assert.match(chunks[0].text, /Backpropagation/);
  assert.match(chunks[0].text, /Gradient descent/, 'the second page must be inside the first window chunk');
});

test('chunking: char-500 produces bounded chunks with full location coverage', () => {
  const longUnits = Array.from({ length: 5 }, (_, i) => ({
    location: `page ${i + 1}`,
    text: `Unit ${i + 1}: ${'learning rate schedules decay the step size over epochs. '.repeat(12)}`,
  }));
  const chunks = chunkUnits(longUnits, 'char-500');
  assert.ok(chunks.length >= 2, 'long text must be split');
  for (const c of chunks) {
    assert.ok(c.text.length <= 500, `chunk too long: ${c.text.length}`);
  }
  const covered = new Set(chunks.flatMap((c) => c.unitLocations));
  assert.deepStrictEqual([...covered].sort(), ['page 1', 'page 2', 'page 3', 'page 4', 'page 5'],
    'every source page must appear in at least one chunk');
});

test('chunking: unknown strategy is rejected', () => {
  assert.throws(() => chunkUnits(SAMPLE_UNITS, 'bogus'), /Unknown chunking strategy/);
  assert.deepStrictEqual(STRATEGY_NAMES, ['page', 'window-2', 'char-500']);
});

test('bm25: ranks the matching document first and returns nothing for disjoint queries', () => {
  const docs = [
    { id: 1, text: 'Backpropagation computes gradients of the loss for every weight.' },
    { id: 2, text: 'Gradient descent updates weights using the learning rate.' },
    { id: 3, text: 'Chocolate cake recipes need flour and sugar.' },
  ];
  const index = bm25.buildIndex(docs);

  const forBackprop = bm25.search(index, 'backpropagation gradients loss', 3);
  assert.strictEqual(forBackprop[0].doc.id, 1);

  const forCake = bm25.search(index, 'cake sugar flour', 3);
  assert.strictEqual(forCake[0].doc.id, 3);

  const nothing = bm25.search(index, 'quantum entanglement', 3);
  assert.deepStrictEqual(nothing, [], 'no token overlap means no results');
});

test('ask endpoint returns fused results with intermediate rankings', async () => {
  const { token, userId } = await registerUser('ask');
  const materialId = materialModel.createMaterial({
    userId,
    fileName: 'ask.pdf',
    fileHash: sha256(Buffer.from(`ask test ${Date.now()}`)),
    fileType: 'pdf',
  });
  materialModel.updateStatus(materialId, 'done');
  chunkModel.replaceChunks(materialId, 'page', chunkUnits(SAMPLE_UNITS, 'page'));

  const res = await request(app)
    .post(`/api/materials/${materialId}/ask`)
    .set('Authorization', `Bearer ${token}`)
    .send({ query: 'How does gradient descent update weights?', k: 2 });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.results.length, 2);
  assert.match(res.body.results[0].text, /Gradient descent|Backpropagation/,
    'the ML page must outrank the cake page');
  assert.ok(res.body.results[0].bm25Rank !== null && res.body.results[0].denseRank !== null,
    'fused results must expose both source ranks');
  assert.ok(Array.isArray(res.body.intermediate.bm25Top));
  assert.ok(Array.isArray(res.body.intermediate.denseTop));
  assert.strictEqual(res.body.intermediate.chunksIndexed, 3);
});

test('ask endpoint validates input and enforces ownership', async () => {
  const otherToken = (await registerUser('ask-other')).token;
  const { token, userId: ownerId } = await registerUser('ask-owner');

  const materialId = materialModel.createMaterial({
    userId: ownerId,
    fileName: 'ask2.pdf',
    fileHash: sha256(Buffer.from(`ask2 test ${Date.now()}`)),
    fileType: 'pdf',
  });
  materialModel.updateStatus(materialId, 'done');
  chunkModel.replaceChunks(materialId, 'page', chunkUnits(SAMPLE_UNITS, 'page'));

  const noToken = await request(app).post(`/api/materials/${materialId}/ask`).send({ query: 'x' });
  assert.strictEqual(noToken.status, 401);

  const badBody = await request(app)
    .post(`/api/materials/${materialId}/ask`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.strictEqual(badBody.status, 400);

  const foreign = await request(app)
    .post(`/api/materials/${materialId}/ask`)
    .set('Authorization', `Bearer ${otherToken}`)
    .send({ query: 'gradient descent' });
  assert.strictEqual(foreign.status, 404, 'another user must not search a foreign material');
});

test('ask on a done material with no stored chunks reports NOT_INDEXED', async () => {
  const { token, userId } = await registerUser('ask-legacy');
  const materialId = materialModel.createMaterial({
    userId,
    fileName: 'legacy.pdf',
    fileHash: sha256(Buffer.from(`legacy ${Date.now()}`)),
    fileType: 'pdf',
  });
  materialModel.updateStatus(materialId, 'done');

  const res = await request(app)
    .post(`/api/materials/${materialId}/ask`)
    .set('Authorization', `Bearer ${token}`)
    .send({ query: 'anything' });

  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.body.notIndexed, true);
});
