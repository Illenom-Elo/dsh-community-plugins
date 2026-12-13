import test from "node:test";
import assert from "node:assert/strict";
import { backoffMs, createTurnBudget, normalizeConfig, providerAllowed, shouldGuard, DEFAULTS } from "./lib/policy.js";

const cfg = normalizeConfig({});

test("rejects empty codes", () => {
  assert.throws(() => normalizeConfig({ codes: [] }), /non-empty/);
});

test("rejects maxDelay < initial", () => {
  assert.throws(() => normalizeConfig({ initialDelayMs: 5000, maxDelayMs: 1000 }), />= initialDelayMs/);
});

test("provider whitelist", () => {
  assert.equal(providerAllowed(cfg, "qwen-token-plan"), true);
  assert.equal(providerAllowed(cfg, "sensenova"), false);
  assert.equal(providerAllowed(normalizeConfig({ providers: [] }), "anything"), true);
});

test("shouldGuard routes code × provider", () => {
  assert.equal(shouldGuard(cfg, { code: "QUOTA" }, "qwen-token-plan"), true);
  assert.equal(shouldGuard(cfg, { code: "QUOTA" }, "sensenova"), false);
  assert.equal(shouldGuard(cfg, { code: "ACCOUNT_QUOTA" }, "qwen-token-plan"), false);
  assert.equal(shouldGuard(cfg, { code: "RATE_LIMIT" }, "qwen-token-plan"), false);
  assert.equal(shouldGuard(cfg, undefined, "qwen-token-plan"), false);
  assert.equal(shouldGuard(cfg, "QUOTA", "qwen-token-plan"), false); // duck-typed junk
});

test("backoff is exponential, capped, jitter-bounded", () => {
  const rng = () => 0.5; // zero jitter
  assert.equal(backoffMs(cfg, 1, rng), 1000);
  assert.equal(backoffMs(cfg, 2, rng), 2000);
  assert.equal(backoffMs(cfg, 6, rng), 30000); // 32000 → capped 30000
  const hi = backoffMs(cfg, 1, () => 1);
  const lo = backoffMs(cfg, 1, () => 0);
  assert.ok(hi > 1000 && hi <= 1200, `hi=${hi}`);
  assert.ok(lo >= 800 && lo < 1000, `lo=${lo}`);
});

test("turn budget resets on new turn", () => {
  const take = createTurnBudget();
  const agent = {};
  assert.equal(take(agent, 7), 1);
  assert.equal(take(agent, 7), 2);
  assert.equal(take(agent, 8), 1); // 新轮＝新预算
});

test("defaults mention only transient-exhaustion code", () => {
  assert.deepEqual(DEFAULTS.codes, ["QUOTA"]);
});
