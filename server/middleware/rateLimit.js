/**
 * Minimal in-memory fixed-window rate limiter (per client IP).
 * Disabled when `max` is 0 — the default for local runs.
 */

function rateLimit({ windowMs, max, message }) {
  const hits = new Map();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  sweep.unref?.();

  return (req, res, next) => {
    if (!max || max <= 0) return next();
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count++;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({
        success: false,
        error: { message: message || 'Too many requests. Please wait a few minutes and try again.', type: 'RATE_LIMITED' },
      });
    }
    return next();
  };
}

module.exports = { rateLimit };
