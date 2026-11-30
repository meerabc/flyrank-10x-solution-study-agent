/**
 * Startup configuration validation.
 *
 * Fail fast on config that cannot possibly work (auth is broken without a
 * real JWT secret), warn on config that only breaks part of the system
 * (LLM processing needs a Gemini key; auth and cached results still work).
 */

const EXAMPLE_JWT_SECRET = 'your-secret-key-here';
const MIN_SECRET_LENGTH = 16;

function assertConfig({ log = console } = {}) {
  const problems = [];

  if (!process.env.JWT_SECRET) {
    problems.push(
      'JWT_SECRET is not set. Authentication cannot work without it. Generate one with: openssl rand -hex 32'
    );
  } else if (process.env.JWT_SECRET === EXAMPLE_JWT_SECRET) {
    problems.push(
      'JWT_SECRET is still the example value from .env.example. Generate a real one with: openssl rand -hex 32'
    );
  } else if (process.env.JWT_SECRET.length < MIN_SECRET_LENGTH) {
    problems.push(
      `JWT_SECRET is too short (min ${MIN_SECRET_LENGTH} characters). Generate one with: openssl rand -hex 32`
    );
  }

  if (problems.length > 0) {
    throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  }

  if (!process.env.GEMINI_API_KEY) {
    log.warn(
      'GEMINI_API_KEY is not set: the server will start, but file processing will fail. ' +
      'Get a free key at https://aistudio.google.com/ and put it in .env'
    );
  }

  return true;
}

module.exports = { assertConfig };
