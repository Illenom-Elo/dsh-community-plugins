# DSH 开源实用插件集（Standalone Plugins）

面向 DeepSeek Harness (`@deepseek-ai/dsh >=0.2.0-rc.2`) 的即装即用开源插件包：全部零外部工程依赖、纯源码可审计、通过离线单测与反证闸，开箱提升日常桌面端与接口容错体验。

## 插件清单

| 插件 | 版本 | 一句话定位 | 兼容性 | 离线验证命令 |
| --- | --- | --- | --- | --- |
| `dsh-quota-guard` | `0.1.0` | **额度误报守卫**：把网关将分钟级限流包装成的 `429 insufficient_quota` 改判为轮内指数退避重试，避免对话被误中断 | `@deepseek-ai/dsh >=0.2.0-rc.2` | `node plugins/dsh-quota-guard/policy.test.mjs` / `harness.test.mjs` |
| `dsh-archive-manager` | `0.3.0` | **归档对话管理**：补齐官方缺失的「归档对话」查看、恢复、回收站式删除、墓碑清理与批量抽屉管理 | `@deepseek-ai/dsh >=0.2.0-rc.2` | `node plugins/dsh-archive-manager/archive-manager.test.mjs` / `handoff-freshness.gate.mjs` |
| `dsh-schedule-batch` | `0.2.0` | **定时任务批量管理**：给官方「自动化任务」页右下角补上筛选、搜索、全选与批量删除浮层 | `@deepseek-ai/dsh >=0.2.0-rc.2` | `node plugins/dsh-schedule-batch/schedule-batch.test.mjs` |
| `dsh-sidebar-fold` | `0.3.1` | **侧栏面板区折叠**：在官方 `nav.panelList` 前加极简折叠表头，只收起面板区而不影响工作区列表 | `@deepseek-ai/dsh >=0.2.0-rc.2` | `node plugins/dsh-sidebar-fold/sidebar-fold.test.mjs` |
| `dsh-permission-colors` | `0.2.0` | **权限风险分级配色**：为权限模式触发器与下拉选项自动上色（完全权限=红 / 工作区修改=黄 / 只读=绿） | `@deepseek-ai/dsh >=0.2.0-rc.2` | `node plugins/dsh-permission-colors/permission-colors.test.cjs` |
| `dsh-account-topbar` | `0.2.0` | **账号入口顶栏化**：Windows 桌面壳下把侧栏底部账号按钮定位于顶部菜单条右侧（不破坏 React 节点） | `@deepseek-ai/dsh >=0.2.0-rc.2` | `node plugins/dsh-account-topbar/account-topbar.test.cjs` |
| `dsh-newchat-composer` | `0.1.0` | **新对话输入框底色对齐**：修复桌面端 hero 态输入框背景发灰发暗的问题，挂载即与聊天态一致 | `@deepseek-ai/dsh >=0.2.0-rc.2` | `node plugins/dsh-newchat-composer/newchat-composer.test.mjs` |

## 安装方式（DSH 桌面端 / CLI）

### 方式 A：单插件 link 安装（推荐，便于本地审计或升级）

```powershell
# 示例：安装 dsh-quota-guard 与 dsh-archive-manager
dsh plugin --profile desktop add "link:<你的本地路径>/plugins/dsh-quota-guard"
dsh plugin --profile desktop add "link:<你的本地路径>/plugins/dsh-archive-manager"
```

### 方式 B：直接通过 GitHub / 包管理器安装（发布到 GitHub 后适用）

```powershell
dsh plugin --profile desktop add "https://github.com/Illenom-Elo/dsh-community-plugins#path:plugins/dsh-quota-guard"
```

> **生效提示**：包含宿主扩展点（`lib/index.js` / `lib/host.js`）的插件受 ESM 模块缓存限制，首次启用或更新源码后需要**重启 DSH** 才生效；纯浏览器半改动通常按 `Ctrl+F5` 即可重载。

## 为什么不包含多智能体协同 / 治理大底座？

与当前主仓强绑定的 3 个协作/治理插件（`dsh-collab-board`、`dsh-governance`、`dsh-goal-console`）因深度依赖工作区内部脚本与规范文件，暂未打包进即装即用插件目录；其解耦清单与拆分说明详见 [DECOUPLING-NOTES.md](./DECOUPLING-NOTES.md)。

## 开源协议

全部 7 个独立导出插件均采用 [MIT License](./LICENSE)。
