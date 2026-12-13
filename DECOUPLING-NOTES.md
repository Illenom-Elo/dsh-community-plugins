# 暂未独立打包插件的解耦说明（Decoupling Notes）

本导出包定位为**零外部工作区依赖、安装即用**的独立 DSH 插件集（7 个独立插件已收在 `plugins/` 目录）。其余 3 个开源方向组件因仍深度耦合主工作区本地目录与规范文件，若直接照搬会导致外部用户安装报错或面板常驻「未就绪」，故暂未打包进 `plugins/`。

以下为精确的耦合盘点与后续独立开源拆分路线：

---

## 1. `dsh-governance`（`v0.1.12`，79 个文件）

- **现状定位**：与已有开源仓库 `Illenom-Elo/dsh-safe-guard` 功能高度重叠，不建议再重复发包，建议把增量校验规则合入 `dsh-safe-guard` 统一维护。
- **阻塞直接打包的外部依赖**：
  - 跨目录导入主仓共享模块：`../../tooling/kill-tree.mjs`、`../../tooling/shared-advance-receipt.mjs`、`../../tooling/factcard-kinds.mjs`；
  - 硬依赖工作区文件：`Agent任务协作/` 规则目录、`config/capabilities_map.json`、`board/board_data.py`、`tools/` 下多个校验脚本及 `.git/pms-guard` 决策账本路径。
- **后续拆分方案**：
  - 仅保留通用命令安全拦截、改前备份、基础决策账本，并把 `kill-tree` 等必要工具函数内联进插件自身目录；全部规则文件路径改为插件配置项或默认相对当前工作区根目录自动探测。

---

## 2. `dsh-collab-board`（`v0.1.18`，30 个文件）

- **现状定位**：社区开源的多会话协作/看板插件同类较多，直接打包带全量内部取数脚本既沉重又难以开箱运行。
- **阻塞直接打包的外部依赖**：
  - 跨目录导入：`../../tooling/shared-host-utils.mjs`、`../../tooling/kill-tree.mjs`；
  - 硬依赖工作区取数层与配置：`board/board_data.py`、`Agent任务协作/docs/协作交接.md`、`config/`、内部派单状态文件与 `bridge/board_bridge.py` 中的本地业务端口引用。
- **后续拆分方案**：
  - 拆出极简精简版 `dsh-collab-board-lite`：去掉私有桥接与工作区脚本依赖，直接在 Node 侧通过文件锁＋原子写维护通用的 Markdown 交接板（默认写入 `<workspace>/.dsh/COLLAB_BOARD.md`），作为通用协作开源样例引流。

---

## 3. `dsh-goal-console`（`v0.1.1`，8 个文件）

- **现状定位**：输入框左侧只读 mini 信息窗，UI 与只读路由设计通用性很好，但数据源探针仍在主仓 `tools/` 中。
- **阻塞直接打包的外部依赖**：
  - 宿主半 `lib/index.js` 直接 spawn 工作区脚本 `tools/state_source_probe.py --json`（外部用户的项目里不存在该脚本，装上后面板只会一直显示「未就绪」）；
  - 跨目录导入：`../../tooling/shared-host-utils.mjs` 与 `../../tooling/kill-tree.mjs`。
- **后续拆分方案**：
  - 把 `readConfigField` 与进程回收辅助内联，把数据收集改为直接在插件 JS/Node 层读取 DSH 宿主事件与会话内存统计（目标文本、当前会话步数、最近压缩时间/token 变化、最近工具拦截计数），即可成为完全零外部脚本依赖的热门小插件。
