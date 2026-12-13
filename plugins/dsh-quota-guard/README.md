# dsh-quota-guard · 额度误报守卫

**症状**：DSH 桌面端「本轮运行失败：当前请求的额度已用尽」，但发一句「继续」立刻成功。

**根因**（2026-09-30 本机取证，见交付报告）：
阿里云 token-plan 网关（`token-plan.maas.qianwenaiapi.com`）把**分钟级 TPM 限流**
（官方错误页锚点 `#token-limit`）包装成 `429 insufficient_quota` 返回；
DSH `isQuotaExceededError` 按英文字样命中 ⇒ 失败码归为 `QUOTA`。
内置 `dsh-llm-retry` 默认 `retryableCodes` **不含** `QUOTA` ⇒ 一次不重试直接终结，
UI 按中立文案渲染「额度已用尽」——额度其实远未用尽，属**误报**。

**方案**：在官方扩展点 `agent/request-error` 瀑布上把白名单内的 `QUOTA` 失败改判为
**轮内重试**（返回 `{ kind: 'retry' }`，agent loop 在同一打开轮内重放失败步）。
退避 1s→30s（抖动 0.2），单轮上限 30 次；用尽放行终态、取消信号优先——
真实长窗耗尽时如实失败，绝不无限重试。

## 与 dsh-retry-boost 的关系（已替代并卸载）

boost 走 `settings.update` 给 llm-pi-ai provider 注入 retryPolicy；本机实测该写入
**未落盘**（`settings.yaml` 不存在、组合树 `providers.*` 无 `retryPolicy`），QUOTA 仍漏。
2026-09-30 功能对照后**借鉴其两项语义并入本插件、随后卸载 boost**（用户授权删除）：

- 「覆盖所有 llm-pi-ai provider」→ 本插件 `providers: []`（空数组＝全站白名单）；
- 「变体路由（vision-toolkit 等旁路）射不中、只能日志警告」→ 本插件挂在 agent-loop 层
  `agent/request-error` 瀑布，**任何 provider 路（含变体旁路）同闸**，天然无死角。

RATE_LIMIT/EMPTY_RESPONSE/SERVER/TIMEOUT/TRANSPORT 等码由内置 `dsh-llm-retry` 默认
覆盖，本插件不重复造；`ACCOUNT_QUOTA` 两边一致不碰（那是可充值的真余额）。
卸载判据（实测已过）：`dsh --profile desktop --dump-config` 中 `retry-boost` 残留 0、
`node_modules\dsh-retry-boost` 不存在、用户 patch 层无引用——QUOTA 防线只剩本插件。

## 配置（roster 行 config）

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `codes` | `["QUOTA"]` | 参与改判的失败码（`ACCOUNT_QUOTA` 勿加：那是可充值的真实余额） |
| `providers` | `["qwen-token-plan"]` | provider 白名单；`[]`＝不限 |
| `maxRetries` | `30` | 单轮守卫重试上限 |
| `initialDelayMs` / `maxDelayMs` | `1000` / `30000` | 指数退避首档/封顶 |
| `jitterRatio` | `0.2` | 抖动比例 |

## 安装

```powershell
dsh plugin --profile desktop add "link:<仓库本地路径>/plugins/dsh-quota-guard"
# 然后确认 desktop profile 的 bundles 列表包含 "dsh-quota-guard"（或经插件管理器勾选）
```

## 验证

- `node --test`：策略纯函数 7/7；
- 生效判据：日志出现 `dsh-quota-guard: 疑似额度误报（code=QUOTA …）— 轮内退避重试`，
  且后续不再以 `message.failure.quota` 终结轮次；
- 卸载＝从 bundles 移除本包（零持久化残留，无需清理 settings）。
