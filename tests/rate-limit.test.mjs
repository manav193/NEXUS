import test from "node:test";
import assert from "node:assert/strict";

import {
  AuditEventType,
  Decision,
  RateLimitDefaults,
  createAction,
  createMemoryAdapter,
  createMemoryAuditSink,
  createRateLimiter,
  executeThroughGateway,
} from "../src/index.mjs";

test("rate limiter validates configuration inputs", () => {
  assert.throws(() => createRateLimiter({ maxActions: 0 }), TypeError);
  assert.throws(() => createRateLimiter({ maxActions: 1.5 }), TypeError);
  assert.throws(() => createRateLimiter({ windowMs: -10 }), TypeError);
  assert.throws(() => createRateLimiter({ keyBy: "actor" }), TypeError);
  assert.throws(() => createRateLimiter({ now: 123 }), TypeError);
  assert.equal(RateLimitDefaults.MAX_ACTIONS, 60);
  assert.equal(RateLimitDefaults.WINDOW_MS, 60_000);
});

test("rate limiter enforces sliding window and retryAfterMs", () => {
  let time = 1_000_000;
  const limiter = createRateLimiter({ maxActions: 2, windowMs: 1_000, now: () => time });
  const action = createAction({ actor: "agent-1", tool: "github", operation: "read_repository" });

  const peek = limiter.inspect(action);
  assert.equal(peek.allowed, true);
  assert.equal(peek.remaining, 2);

  const first = limiter.consume(action);
  assert.equal(first.allowed, true);
  assert.equal(first.decision, Decision.ALLOW);
  assert.equal(first.remaining, 1);
  assert.equal(first.retryAfterMs, 0);

  time += 400;
  const second = limiter.consume(action);
  assert.equal(second.allowed, true);
  assert.equal(second.remaining, 0);

  time += 100;
  const blocked = limiter.consume(action);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.decision, Decision.DENY);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterMs, 500);
  assert.deepEqual(blocked.reasonCodes, ["RATE_LIMIT_EXCEEDED"]);

  // Advance past the first event's window (1000ms), freeing 1 slot
  time += 500;
  const recovered = limiter.consume(action);
  assert.equal(recovered.allowed, true);
  assert.equal(recovered.remaining, 0);
});

test("rate limiter isolates keys and supports reset", () => {
  let time = 10_000;
  const limiter = createRateLimiter({ maxActions: 1, windowMs: 5_000, now: () => time });
  const actionA = createAction({ actor: "agent-a", tool: "github", operation: "read_repository" });
  const actionB = createAction({ actor: "agent-b", tool: "github", operation: "read_repository" });

  assert.equal(limiter.consume(actionA).allowed, true);
  assert.equal(limiter.consume(actionA).allowed, false);
  assert.equal(limiter.consume(actionB).allowed, true);

  limiter.reset(actionA);
  assert.equal(limiter.consume(actionA).allowed, true);
  assert.equal(limiter.consume(actionB).allowed, false);

  limiter.reset();
  assert.equal(limiter.consume(actionB).allowed, true);
});

test("gateway blocks actions exceeding rate limiter and records audit event", async () => {
  let time = 50_000;
  const adapter = createMemoryAdapter();
  const auditSink = createMemoryAuditSink();
  const rateLimiter = createRateLimiter({ maxActions: 2, windowMs: 10_000, now: () => time });
  const action = createAction({ actor: "agent-loop", tool: "github", operation: "read_repository" });
  const policies = [{ id: "allow-read", effect: Decision.ALLOW, match: { operation: "read_repository" } }];

  const r1 = await executeThroughGateway({ action, policies, adapter, auditSink, rateLimiter });
  const r2 = await executeThroughGateway({ action, policies, adapter, auditSink, rateLimiter });
  const r3 = await executeThroughGateway({ action, policies, adapter, auditSink, rateLimiter });

  assert.equal(r1.executed, true);
  assert.equal(r2.executed, true);
  assert.equal(r3.executed, false);
  assert.equal(r3.decision.decision, Decision.DENY);
  assert.deepEqual(r3.decision.reasonCodes, ["RATE_LIMIT_EXCEEDED"]);
  assert.equal(adapter.calls.length, 2);

  const blockedEvents = auditSink.list().filter((e) => e.type === AuditEventType.BLOCKED);
  assert.equal(blockedEvents.length, 1);
  assert.equal(blockedEvents[0].errorCode, "RATE_LIMIT_EXCEEDED");
});

test("gateway rejects invalid rateLimiter", async () => {
  const adapter = createMemoryAdapter();
  const action = createAction({ actor: "agent", tool: "github", operation: "read_repository" });

  await assert.rejects(
    executeThroughGateway({ action, adapter, rateLimiter: {} }),
    (error) => error.code === "INVALID_RATE_LIMITER",
  );
});
