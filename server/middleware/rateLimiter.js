// Lightweight, memory-efficient in-memory fixed-window rate limiter.
// Counters live in this process only: with several instances behind a load balancer each one counts separately,
// so production deployments should add an AWS WAF rate-based rule in front as the shared limit.

const MAX_BUCKETS = 10000;

function rateLimiter({ name, windowMs = 60 * 1000, max = 30, message = 'Too many requests. Please try again later.' }) {
  if (!name) {
    throw new Error('rateLimiter requires a unique name so separate limiters never share counters.');
  }

  // Each limiter gets its own store so e.g. login and register limits don't consume each other's budget
  const clientBuckets = new Map();

  // Periodically clean stale records
  setInterval(() => {
    const now = Date.now();
    for (const [key, data] of clientBuckets.entries()) {
      if (now > data.resetTime) {
        clientBuckets.delete(key);
      }
    }
  }, 5 * 60 * 1000).unref();

  return (req, res, next) => {
    // req.ip honours the app's 'trust proxy' setting; never read X-Forwarded-For directly (clients can forge it)
    const key = `${name}:${req.ip || req.socket.remoteAddress || 'unknown'}`;
    const now = Date.now();

    let record = clientBuckets.get(key);

    if (!record || now > record.resetTime) {
      if (!record && clientBuckets.size >= MAX_BUCKETS) {
        // Evict oldest key so distributed IP sprays cannot grow memory without bound
        const oldestKey = clientBuckets.keys().next().value;
        if (oldestKey !== undefined) clientBuckets.delete(oldestKey);
      }
      record = { count: 1, resetTime: now + windowMs };
      clientBuckets.set(key, record);
      return next();
    }

    record.count += 1;

    if (record.count > max) {
      const retryAfter = Math.ceil((record.resetTime - now) / 1000);
      res.setHeader('Retry-After', retryAfter);
      return res.status(429).json({
        success: false,
        message,
        retryAfterSeconds: retryAfter
      });
    }

    next();
  };
}

module.exports = rateLimiter;
