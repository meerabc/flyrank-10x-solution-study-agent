// Parsing tests for the Gemini service with a mocked model — no network, no
// key. Guards the lazy-init wiring (a regression here broke extractConcept
// silently until the first real upload) and the LLM-output parsing.

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-not-for-production';
// Own throwaway database per test file process: parallel test files must not
// share state or touch the dev database.
process.env.DB_PATH = require('path').join(require('os').tmpdir(), `study-coach-tests-${process.pid}-${Date.now()}.sqlite`);

const { test } = require('node:test');
const assert = require('node:assert');
const gemini = require('../src/services/gemini.service');

function fakeModel(responses) {
  let call = 0;
  return {
    calls: 0,
    async generateContent() {
      this.calls += 1;
      const text = responses[Math.min(call, responses.length - 1)];
      call += 1;
      return { response: { text: () => text } };
    },
  };
}

test('extractConcept parses CONCEPT and CONFIDENCE lines', async () => {
  const fake = fakeModel(['CONCEPT: Backpropagation applies the chain rule per layer.\nCONFIDENCE: high']);
  gemini.__setModelForTests(fake);
  const out = await gemini.extractConcept({ text: 'some slide text' });
  assert.strictEqual(out.concept, 'Backpropagation applies the chain rule per layer.');
  assert.strictEqual(out.confidence, 'high');
  assert.strictEqual(fake.calls, 1);
});

test('extractConcept falls back to the raw response when the format is missing', async () => {
  gemini.__setModelForTests(fakeModel(['The slide talks about momentum optimizers.']));
  const out = await gemini.extractConcept({ text: 'slide text' });
  assert.strictEqual(out.concept, 'The slide talks about momentum optimizers.');
  assert.strictEqual(out.confidence, 'unknown');
});

test('generateQuestion parses all three fields and defaults the type', async () => {
  gemini.__setModelForTests(fakeModel(['QUESTION: What does the chain rule do?\nANSWER: Composes per-layer gradients.\nTYPE: applied']));
  const out = await gemini.generateQuestion({ concept: 'chain rule' });
  assert.strictEqual(out.question, 'What does the chain rule do?');
  assert.strictEqual(out.answer, 'Composes per-layer gradients.');
  assert.strictEqual(out.type, 'applied');
});

test('generateGoldenQuestion returns null for skip responses', async () => {
  gemini.__setModelForTests(fakeModel(['skip']));
  const out = await gemini.generateGoldenQuestion({ text: 'Title slide, course code only.' });
  assert.strictEqual(out.question, null);
});

test('without a key, the service fails at call time with a clear error', async () => {
  const savedKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  gemini.__setModelForTests(null);
  await assert.rejects(
    () => gemini.extractConcept({ text: 'x' }),
    /GEMINI_API_KEY is not set/
  );
  process.env.GEMINI_API_KEY = savedKey;
});
