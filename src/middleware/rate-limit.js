/**
 * Minimal in-memory fixed-window rate limiter, dependency-free.
 * Keyed by IP, one bucket per IP. Intended for the auth endpoints where
 * brute-force attempts are the realistic threat; the API itself stays open.
 *
 * Not suitable for multi-instance deployments (state is per process); that
 * limitation is documented in the README alongside the in-process job queue.
 */

const WINDOW_MS = 60000;
const buckets = new Map(); // ip -> { count, windowStart }

function authRateLimit(req, res, next) {
  const max = parseInt(process.env.AUTH_RATE_LIMIT_MAX, 10) || 10;
  const key = req.ip || 'unknown';
  const now = Date.now();

  const bucket = buckets.get(key);
  if (!bucket || now - bucket.windowStart >= WINDOW_MS) {
    buckets.set(key, { count: 1, windowStart: now });
    return next();
  }

  bucket.count += 1;
  if (bucket.count > max) {
    return res.status(429).json({ error: 'Too many requests, try again in a minute' });
  }
  next();
}

// Test hook: node:test runs each file in its own process, but tests within a
// file share the bucket keyed by 127.0.0.1.
function resetForTests() {
  buckets.clear();
}

module.exports = { authRateLimit, resetForTests };
