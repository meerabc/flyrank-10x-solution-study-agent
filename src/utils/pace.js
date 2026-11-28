/**
 * Pacing and retry helpers shared by the background processor and the
 * offline scripts that call the Gemini API (golden-set draft builder).
 * The free tier allows 15 requests per minute; one call every 10s stays
 * comfortably under it (see BUILDLOG.md for how this was measured).
 */

// Pacing between consecutive LLM calls. Gemini's free tier allows 15 requests
// per minute; the default of 10s between calls stays comfortably under it
// (see BUILDLOG.md). LLM_PACING_MS overrides it (tests, offline tooling).
const PACING_MS = parseInt(process.env.LLM_PACING_MS, 10) || 10000;
const LLM_CALL_TIMEOUT_MS = 120000;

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

module.exports = { delay, isRateLimitError, callWithRetry, withTimeout, PACING_MS, LLM_CALL_TIMEOUT_MS };
