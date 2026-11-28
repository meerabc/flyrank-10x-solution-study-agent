/**
 * Builds a DRAFT golden set for the retrieval benchmark from a real document.
 *
 * Usage:
 *   node scripts/build-golden-draft.js path/to/lecture.pdf eval/golden/lecture.draft.json
 *
 * For each page/slide it asks Gemini to write one natural study question
 * whose answer is contained on that page. The page is therefore the gold
 * location of its own question. YOU then verify the draft by hand — delete
 * bad questions, fix gold locations, optionally add extra questions or
 * distractor questions whose answers live on a different page. Only save the
 * verified file as <name>.golden.json; never evaluate on an unverified draft.
 *
 * Requires GEMINI_API_KEY in .env. Calls are paced for the free tier
 * (~10s between requests), so a 40-page document takes roughly 7 minutes.
 */

require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { ingestPdf } = require('../src/services/ingest-pdf.service');
const { ingestPptx } = require('../src/services/ingest-pptx.service');
const { generateGoldenQuestion } = require('../src/services/gemini.service');
const { delay, callWithRetry, withTimeout, PACING_MS } = require('../src/utils/pace');

async function main() {
  const docPath = process.argv[2];
  const outPath = process.argv[3];
  if (!docPath || !outPath) {
    console.error('Usage: node scripts/build-golden-draft.js <file.pdf|file.pptx> <output.draft.json>');
    process.exit(1);
  }
  if (!process.env.GEMINI_API_KEY) {
    console.error('GEMINI_API_KEY is not set. Add it to .env first (free key: https://aistudio.google.com/).');
    process.exit(1);
  }

  const ext = path.extname(docPath).toLowerCase();
  const unitType = ext === '.pdf' ? 'pdf' : ext === '.pptx' ? 'pptx' : null;
  if (!unitType) {
    console.error('Only .pdf and .pptx files are supported.');
    process.exit(1);
  }

  console.log(`Ingesting ${docPath}...`);
  let units;
  if (unitType === 'pdf') {
    const result = await ingestPdf(docPath);
    units = result.pages.map((p) => ({ location: `page ${p.pageNumber}`, text: p.text }));
  } else {
    const result = await ingestPptx(docPath);
    units = result.slides.map((s) => ({ location: `slide ${s.slideNumber}`, text: s.text }));
  }
  units = units.filter((u) => (u.text || '').trim().length > 20);
  console.log(`${units.length} non-empty units. Drafting questions (paced ~${PACING_MS / 1000}s between calls)...`);

  const questions = [];
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    process.stdout.write(`[${i + 1}/${units.length}] ${unit.location}: `);
    try {
      const { question } = await callWithRetry(() =>
        withTimeout(generateGoldenQuestion({ text: unit.text }), 'Golden question draft')
      );
      if (question) {
        questions.push({ q: question, goldLocations: [unit.location], verified: false });
        console.log(JSON.stringify(question));
      } else {
        console.log('(skipped: no substantive content)');
      }
    } catch (err) {
      console.log(`ERROR: ${err.message}`);
    }
    if (i < units.length - 1) await delay(PACING_MS);
  }

  const draft = {
    docPath: path.relative(process.cwd(), path.resolve(docPath)),
    unitType,
    questions,
    _note: 'DRAFT — verify every question and gold location by hand, then save as <name>.golden.json',
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(draft, null, 2));
  console.log(`\nDraft written to ${outPath} with ${questions.length} questions.`);
  console.log('Next: verify each question, then rename the file to <name>.golden.json and run: npm run eval -- <name>.golden.json');
}

main().catch((err) => {
  console.error('DRAFT BUILD FAILED:', err.message);
  process.exit(1);
});
