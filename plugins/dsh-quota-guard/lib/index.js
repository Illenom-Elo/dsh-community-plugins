/**
 * dsh-quota-guard — DSH 宿主插件入口。
 *
 * 在 `agent/request-error` 瀑布上把网关瞬时限流被误判成 `QUOTA` 的失败改判为
 * **轮内重试**：等待退避时长后返回 `{ kind: 'retry' }`（不调 next），agent loop
 * 在仍打开的同一轮内重放失败步。这条重试不占 provider 内置重试预算、不落任何
 * settings 持久化——与 dsh-retry-boost 的差异即在此：boost 走 settings.update
 * 注入 provider retryPolicy，写入未持久化/未热更时 QUOTA 照漏（本机 2026-09-30
 * 实测：组合树无 retryPolicy、settings.yaml 不存在、当日多轮以
 * 「当前请求的额度已用尽」终结）。本守卫不依赖那条通路。
 *
 * 诚实边界：预算用尽后放行 next()，由下游恢复或普通轮次错误终结——绝不无限重试；
 * 取消信号（用户停止）优先，立刻放行不吞中止。
 */

import { backoffMs, createTurnBudget, normalizeConfig, shouldGuard } from "./policy.js";

/** Plugin identity, matched by the cordis.patch.yml roster row. */
export const name = "quota-guard";

/** Abortable sleep: resolves false when the signal fires first. */
function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx - cordis plugin context.
 * @param {object} [config] - roster row config（键见 lib/policy.js DEFAULTS）。
 */
export function apply(ctx, config = {}) {
  let cfg;
  try {
    cfg = normalizeConfig(config);
  } catch (error) {
    ctx.logger.error("dsh-quota-guard: %s", error.message);
    return;
  }
  ctx.logger.info(
    "dsh-quota-guard: codes=%s providers=%s maxRetries=%d backoff=%dms->%dms jitter=%.2f",
    cfg.codes.join(","),
    cfg.providers.length ? cfg.providers.join(",") : "*",
    cfg.maxRetries,
    cfg.initialDelayMs,
    cfg.maxDelayMs,
    cfg.jitterRatio,
  );

  const takeTurnAttempt = createTurnBudget();
  /** agent -> 上次告警的 turn（每轮只 warn 一次，重放期降为 info，防日志刷屏）。 */
  const warnedTurns = new WeakMap();

  ctx.on("agent/request-error", async ({ agent, turn, step, provider, failure, signal }, next) => {
    if (!shouldGuard(cfg, failure, provider)) return next();
    const attempt = takeTurnAttempt(agent, turn);
    if (attempt > cfg.maxRetries) {
      ctx.logger.warn(
        "dsh-quota-guard: turn %d exhausted (code=%s attempts=%d) — 放行终态（真实额度耗尽或长窗限流时如实失败）",
        turn, failure.code, cfg.maxRetries,
      );
      return next();
    }
    const wait = backoffMs(cfg, attempt);
    if (warnedTurns.get(agent) !== turn) {
      warnedTurns.set(agent, turn);
      ctx.logger.warn(
        "dsh-quota-guard: 疑似额度误报（code=%s provider=%s）— 轮内退避重试，turn=%d step=%d wait=%dms；原文：%s",
        failure.code, provider ?? "?", turn, step, wait, String(failure.message ?? "").slice(0, 200),
      );
    } else {
      ctx.logger.info("dsh-quota-guard: retry %d/%d in %dms (turn=%d)", attempt, cfg.maxRetries, wait, turn);
    }
    const slept = await sleep(wait, signal);
    if (!slept) return next(); // 用户取消优先：不吞中止
    return { kind: "retry" };
  });
}
