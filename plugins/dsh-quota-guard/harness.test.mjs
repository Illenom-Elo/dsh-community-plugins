import assert from "node:assert/strict";
import { apply } from "./lib/index.js";

const logs = [];
const fakeLogger = {
  info: (fmt, ...a) => logs.push(["info", fmt, ...a]),
  warn: (fmt, ...a) => logs.push(["warn", fmt, ...a]),
  error: (fmt, ...a) => logs.push(["error", fmt, ...a]),
};

let listener = null;
const ctx = {
  logger: fakeLogger,
  on(name, fn) {
    assert.equal(name, "agent/request-error");
    listener = fn;
    return () => { listener = null; };
  },
};

apply(ctx, { providers: ["qwen-token-plan"], maxRetries: 2, initialDelayMs: 20, maxDelayMs: 40, jitterRatio: 0 });
assert.ok(listener, "listener registered");

const agent = {};
const quota = { code: "QUOTA", message: "429: insufficient_quota" };
const next = async () => "PASSED_THROUGH";

// 1) 白名单内 QUOTA ⇒ {kind:'retry'}
let r = await listener({ agent, turn: 1, step: 0, provider: "qwen-token-plan", failure: quota, signal: undefined }, next);
assert.deepEqual(r, { kind: "retry" });

// 2) 第二次仍在预算内
r = await listener({ agent, turn: 1, step: 0, provider: "qwen-token-plan", failure: quota, signal: undefined }, next);
assert.deepEqual(r, { kind: "retry" });

// 3) 第三次超预算 ⇒ 放行终态
r = await listener({ agent, turn: 1, step: 0, provider: "qwen-token-plan", failure: quota, signal: undefined }, next);
assert.equal(r, "PASSED_THROUGH");
assert.ok(logs.some((l) => String(l[1]).includes("exhausted")), "exhaustion logged");

// 4) 新轮重新计预算
r = await listener({ agent, turn: 2, step: 0, provider: "qwen-token-plan", failure: quota, signal: undefined }, next);
assert.deepEqual(r, { kind: "retry" });

// 5) 非白名单 provider / 非白名单码 直通
r = await listener({ agent, turn: 3, step: 0, provider: "sensenova", failure: quota, signal: undefined }, next);
assert.equal(r, "PASSED_THROUGH");
r = await listener({ agent, turn: 3, step: 0, provider: "qwen-token-plan", failure: { code: "AUTH" }, signal: undefined }, next);
assert.equal(r, "PASSED_THROUGH");

// 6) 已中止的 signal ⇒ 不吞取消，直通
const ac = new AbortController();
ac.abort();
r = await listener({ agent, turn: 4, step: 0, provider: "qwen-token-plan", failure: quota, signal: ac.signal }, next);
assert.equal(r, "PASSED_THROUGH");

console.log("behavior harness: 6/6 PASS");
