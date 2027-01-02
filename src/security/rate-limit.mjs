import { Decision } from "../core/types.mjs";

const DEFAULT_MAX_ACTIONS = 60;
const DEFAULT_WINDOW_MS = 60_000;

export const RateLimitDefaults = Object.freeze({
  MAX_ACTIONS: DEFAULT_MAX_ACTIONS,
  WINDOW_MS: DEFAULT_WINDOW_MS,
});

function defaultKeyBy(action) {
  const actor = action?.actor ?? "unknown";
  const tool = action?.tool ?? "unknown";
  const operation = action?.operation ?? "unknown";
  return `${actor}:${tool}:${operation}`;
}

export function createRateLimiter({
  maxActions = DEFAULT_MAX_ACTIONS,
  windowMs = DEFAULT_WINDOW_MS,
  keyBy = defaultKeyBy,
  now = () => Date.now(),
} = {}) {
  if (!Number.isSafeInteger(maxActions) || maxActions <= 0) {
    throw new TypeError("maxActions must be a positive safe integer");
  }
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
    throw new TypeError("windowMs must be a positive safe integer");
  }
  if (typeof keyBy !== "function") {
    throw new TypeError("keyBy must be a function");
  }
  if (typeof now !== "function") {
    throw new TypeError("now must be a function");
  }

  const buckets = new Map();

  function prune(key, timestamp) {
    const existing = buckets.get(key);
    if (!existing) return [];
    const cutoff = timestamp - windowMs;
    const active = existing.filter((entry) => entry > cutoff);
    if (active.length === 0) {
      buckets.delete(key);
    } else if (active.length !== existing.length) {
      buckets.set(key, active);
    }
    return active;
  }

  function buildResult({ key, allowed, active, timestamp }) {
    const remaining = Math.max(0, maxActions - active.length);
    const oldest = active.length > 0 ? active[0] : timestamp;
    const resetMs = oldest + windowMs;
    const retryAfterMs = allowed ? 0 : Math.max(0, resetMs - timestamp);

    return Object.freeze({
      allowed,
      decision: allowed ? Decision.ALLOW : Decision.DENY,
      key,
      limit: maxActions,
      remaining,
      resetAt: new Date(resetMs).toISOString(),
      retryAfterMs,
      reasonCodes: Object.freeze(allowed ? [] : ["RATE_LIMIT_EXCEEDED"]),
    });
  }

  return Object.freeze({
    inspect(action) {
      const key = String(keyBy(action));
      const timestamp = now();
      const active = prune(key, timestamp);
      return buildResult({
        key,
        allowed: active.length < maxActions,
        active,
        timestamp,
      });
    },

    consume(action) {
      const key = String(keyBy(action));
      const timestamp = now();
      const active = prune(key, timestamp);

      if (active.length >= maxActions) {
        return buildResult({
          key,
          allowed: false,
          active,
          timestamp,
        });
      }

      const next = [...active, timestamp];
      buckets.set(key, next);
      return buildResult({
        key,
        allowed: true,
        active: next,
        timestamp,
      });
    },

    reset(target = null) {
      if (target == null) {
        buckets.clear();
        return;
      }
      const key = typeof target === "string" ? target : String(keyBy(target));
      buckets.delete(key);
    },
  });
}
