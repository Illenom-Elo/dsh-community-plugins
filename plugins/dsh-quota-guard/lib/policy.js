/**
 * dsh-quota-guard — 纯策略模块（无 IO、可单测）。
 *
 * 背景（2026-09-30 取证）：阿里云 token-plan 网关把**分钟级 TPM 限流**
 * （error-code#token-limit）包装成 `429 insufficient_quota` 返回；DSH 的
 * `isQuotaExceededError` 按英文字样命中 ⇒ code=`QUOTA`。内置 `dsh-llm-retry`
 * 的默认 `retryableCodes` 不含 QUOTA ⇒ 直接 fail-fast，UI 终结文案显示中立的
 * 「当前请求的额度已用尽」——即用户所报误报，手动发「继续」往往立刻成功。
 *
 * 本模块只负责判定与退避算术；事件挂接在 index.js。
 */

/** 与 plugin-manager roster 行 config 对应的默认策略。 */
export const DEFAULTS = {
  /** 参与改判重试的失败码。QUOTA 为误报主码；可加 RATE_LIMIT 之外的补充码。 */
  codes: ["QUOTA"],
  /** provider 白名单；空数组＝不挑 provider（默认保守：只放行已知误报面）。 */
  providers: ["qwen-token-plan"],
  /** 单轮（turn）内的守卫重试上限；用尽后如实放行终态，不无限重试。 */
  maxRetries: 30,
  /** 指数退避首档（ms）。 */
  initialDelayMs: 1000,
  /** 指数退避封顶（ms）。 */
  maxDelayMs: 30000,
  /** 退避抖动比例 0–1：实际等待 ∈ [d*(1-j), d*(1+j)]，防同拍共振。 */
  jitterRatio: 0.2,
};

/** 归一并校验收入的 config；非法值抛错，由入口捕获后拒绝启动（不静默半参）。 */
export function normalizeConfig(raw = {}) {
  const cfg = { ...DEFAULTS, ...raw };
  if (!Array.isArray(cfg.codes) || cfg.codes.length === 0)
    throw new Error("quota-guard: config.codes must be a non-empty array");
  if (!Array.isArray(cfg.providers))
    throw new Error("quota-guard: config.providers must be an array (empty = any provider)");
  const int = (v, k) => {
    if (!Number.isInteger(v) || v <= 0) throw new Error(`quota-guard: config.${k} must be a positive integer`);
    return v;
  };
  cfg.maxRetries = int(cfg.maxRetries, "maxRetries");
  cfg.initialDelayMs = int(cfg.initialDelayMs, "initialDelayMs");
  cfg.maxDelayMs = int(cfg.maxDelayMs, "maxDelayMs");
  if (cfg.maxDelayMs < cfg.initialDelayMs)
    throw new Error("quota-guard: config.maxDelayMs must be >= initialDelayMs");
  if (typeof cfg.jitterRatio !== "number" || cfg.jitterRatio < 0 || cfg.jitterRatio > 1)
    throw new Error("quota-guard: config.jitterRatio must be in [0,1]");
  return cfg;
}

/** provider 是否放行：白名单空＝全部放行。 */
export function providerAllowed(cfg, provider) {
  if (cfg.providers.length === 0) return true;
  return typeof provider === "string" && cfg.providers.includes(provider);
}

/** 本失败是否属于本守卫的改判面：码命中白名单且（未限定或 provider 命中）。 */
export function shouldGuard(cfg, failure, provider) {
  const code = failure && typeof failure === "object" ? failure.code : undefined;
  if (typeof code !== "string") return false;
  if (!cfg.codes.includes(code)) return false;
  return providerAllowed(cfg, provider);
}

/**
 * 第 n（1 起）次守卫重试的等待毫秒数：指数退避＋封顶＋（由 rng 决定的）对称抖动。
 * rng 注入以便测试确定性。
 */
export function backoffMs(cfg, attempt, rng = Math.random) {
  const exp = Math.min(cfg.maxDelayMs, cfg.initialDelayMs * 2 ** (attempt - 1));
  const jitter = exp * cfg.jitterRatio * (2 * rng() - 1);
  return Math.max(0, Math.round(exp + jitter));
}

/**
 * 单轮守卫计数器：按 (agent, turn) 归户；turn 前进即清零。
 * 返回 `take(agent, turn)`：本轮预算内返回第 n 次（1 起），用尽返回 null。
 */
export function createTurnBudget() {
  const seen = new WeakMap();
  return function take(agent, turn) {
    const prev = seen.get(agent);
    const count = prev && prev.turn === turn ? prev.count + 1 : 1;
    seen.set(agent, { turn, count });
    return count;
  };
}
