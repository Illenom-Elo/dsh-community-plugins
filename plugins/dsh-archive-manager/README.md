# dsh-archive-manager

补齐 DSH 归档能力的**缺失半面**：官方只有「归档会话」（侧栏右键 → `workspace.archiveSession`），
归档之后**没有任何查看／恢复／删除入口**——`unarchive` 在官方代码里只活在一句注释里
（`dsh-host-apiproxy/lib/types/api/workspace.d.ts:110` "a future unarchive restores its position"）。
本插件提供「归档对话」侧栏面板＋`archived_session_*` 模型工具：

- **恢复**＝取消归档，会话**放回归档前的原项目原位置**；
- **删除**＝**回收站式**（2026-10-05 用户裁定）：会话目录整体移到 `~/.dsh/trash/sessions/`，
  移回原路径即恢复，**不提供不可逆删除**。

## 原理（为什么不需要重启也不直接改 json）

1. 归档集合真源＝`workspace` 域 global 的 `archivedSessionIds`
   （落盘＝`~/.dsh/storages/workspace.json`，运行期由 `dsh-workspace` 的 `WorkspaceRegistry` 独占读写）。
2. 编译后的 registry 把 `enqueueOperation / requireState / setState` 留成了**运行时公开原型方法**
   （TS `private` 只存在于类型层）。插件的恢复＝在 registry **自己的串行操作队列**里做
   `setState({...state, archivedSessionIds: 去掉该 id})`——与官方 `archiveSession` 同条写链、
   同一次 `global.set` 持久化；语义照 README 明文：**只移除 id、不动 Workspace 记账、未归档 id 不写盘**。
3. `global.set` 触发 `domain/changed` → 宿主 `dsh-host-apiproxy` 既有侦听（`lib/index.js:3644-3671`）
   比对归档集合变化后自动向所有连接客户端派发 `host/archived-sessions-changed` →
   **侧栏会话树实时重新出现该会话，无需刷新/重启**。
4. 列表数据＝`sessionPersistence.list()` 头（createdAt/cwd）＋逐条 `readFrom(id,0)` fold
   `session/title` 事件（兜底＝首条人类文本 40 字）；读失败只降级该行，5s TTL memo 防打爆。
5. **删除为什么只能自己动文件系统**（00O14 取证）：官方**没有**会话删除写链——`workspace.delete`
   是注销**工作区**（`dsh-workspace/lib/index.js:518-553` 只动 `workspaceIds` 与 `workspaces` 表，
   会话日志明文不动），`SessionPersistence` 抽象面
   （`dsh-session-persistence/lib/types/index.d.ts:60-188`）只有
   `locate/create/append/prepare/load/inspect/readFrom/list/listSnapshots`，**无 `delete`**。
   故删除＝本插件自实现：**移目录**；二轮起**不再写 registry**（见下节）。
   投影缓存（`storages/session_projcache/sessions/<sessionId>.json`）随删搬进回收站；
   `dsh-session-query-sqlite` 的索引是**按观测自愈**的（`_deleteSession` 只在观测不到该会话时跑），无需插手。

**绝不做的事**：不直接编辑 `workspace.json` 或 `workspaces` 表（会与 registry 内存态分叉、且被
`validateStoredState` 判故）；不 monkey-patch 官方 RPC；**不做不可逆删除**（只有回收站式移走，没有 `purge`）。

## 删除的语义（二轮修订 · 2026-10-05 · 墓碑式）

**删除只移目录，归档 id 留在归档集合里当墓碑。**

### 为什么改（实机点验报障的根因）

用户实机点验报障：「归档对话里删除后，它又在侧栏工作区里出现了，可实际对话已删除。」取证链：

1. 侧栏对会话的**唯一**可见性掩码就是归档集合
   （`dsh-client-ui-workspace/lib/client.js` `groupByWorkspace` → `sessionVisible`：`!archived.has(session.id)`）；
2. 客户端会话列表对**冷会话**只吃基线快照（`session.list`）；宿主只在**活会话销毁**（`session/disposed`）
   时才发移除帧 `host/session-removed`（`dsh-host-apiproxy/lib/index.js:3624-3629`）
   ⇒ 日志被移走的冷会话，那份旧摘要在客户端**永远等不到移除帧**，直到重连/刷新；
3. 首版「删除＝移目录 ＋ **摘归档 id**」恰好把唯一那层掩码撕掉 ⇒ 被删会话立刻以「未归档」的姿态
   回到侧栏（工作区记账位里还留着它，或落到「未分组」）。

### 二轮行为

1. 会话目录 `~/.dsh/sessions/<项目目录>/<sessionId>/` 整目录移到
   `~/.dsh/trash/sessions/<YYYYMMDD-HHmmss>-<sessionId>/`（同名冲突补 `-2`），并写入
   `trash.json`（含 `originalPath`／`deletedAt`／恢复指引）；
2. **id 留在归档集合**（墓碑）⇒ 侧栏**始终隐藏**它，绝不再冒出来；本步不写 registry，
   删除因此是**单步文件系统操作**（没有"写链失败"半途窗口，也无需回滚）；
3. 投影缓存条目一并移进回收站：**先按文件名** `<sessionId>.json`（含 `<id>.json.*`）精确命中
   （活体取证 2026-10-05：缓存内容里**不含**会话 id，首版"按内容命中"永远匹配不上），
   别的名字才退化为内容扫描（`budgetBytes` 只约束内容扫描）；
4. **工作区记账位故意保留**（`workspaces` 表里该会话的 `sessionIds` 槽不动），所以移回即**原位复活**；
   代价是宿主启动时会对每个已删会话打一行 `filtered session '…' from membership: session header is missing`
   警告（`dsh-workspace/lib/index.js:709-719`，仅 warn，`validateStoredState` 不校验）。

### 面板怎么不显示幽灵行

列表接口按「会话日志是否还在磁盘上」给归档 id 分档（`partitionArchivedByLogPresence`）：

- **日志在** ⇒ `data.rows` 正常可恢复行（旧行为不变）；
- **日志不在**（回收站式删除的墓碑，或日志被手工搬走）⇒ **不进 `rows`**，改在 `data.missingLog`
  披露（含回收站目录与原路径）⇒ 面板「已删除 N 条」区显示"移回此处即恢复"，
  **不静默丢**（会话根读不到时一律归 present，降级＝维持旧行为，绝不把整表误判成已删除）。

**手动恢复全流程**＝把回收站目录整体移回它 `trash.json` 里的 `originalPath`（父目录不存在会自动创建）
→ 刷新面板 ⇒ 它重新出现在可恢复表里 → 点「恢复」⇒ 归档 id 被摘掉、会话回原项目原位置。

**恢复侧的配套闸**：若某 id 仍在归档集合、而磁盘上找不到它的日志，`restore` **拒绝**执行
（`session-log-missing`）——放它回侧栏只会造出"点开是空/打不开"的幽灵行。

**拒绝而不是硬干的情形**：id 形状非法（含路径分隔／上跳）／在 `protectSessionIds` 保护名单里／
**不在归档集合**（删除的前置契约：非归档会话请先在侧栏右键「归档会话」）／磁盘上找不到日志目录／
目录被占用（会话正打开）。

可选配置（`lib/host.js` 的 `settings()`，profile 侧不写也有一致默认）：

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `sessionsRoot` | `<DSH_HOME>/sessions` | 会话根（列表读＋删除定位＋日志存在性判档） |
| `trashRoot` | `<DSH_HOME>/trash/sessions` | 回收站根（删除目标＋`missingLog` 的原路径来源） |
| `projectionCacheRoot` | `<DSH_HOME>/storages/session_projcache/sessions` | 投影缓存根；设 `null` 可关闭这步清理 |
| `protectSessionIds` | `[]` | 永不允许删除的会话 id 名单 |
| `listCacheMs` | `5000` | 列表 TTL memo |

## 行消失帧（三轮修订 · 2026-10-11 · 「归档后删除又回到工作区」）

**现象**：归档 → 删除 → 清理记录 ⇒ 已删对话重新出现在侧栏（本机实测落在「未分组」，
会话 id `session-45827009…`，日志已在 `~/.dsh/trash/sessions/`）。

### 根因（活体取证）

侧栏那一行的唯一来源是**客户端会话列表基线**，而它只被两件事纠正：

1. 官方转发事件 **`api-session/removed`**（`dsh-api-remotes` 转发白名单；客户端
   `sessions.handleSessionRemoved(id)` 记一条 remove 变更并丢弃该行）——
   宿主自己只在 `session/disposed`（**活**会话销毁）时发；
2. 一次完整 `session.list` 刷新——`mergeOrderedBaseline` 明确「基线里没有的身份即删除」。

冷会话的目录被移走后，①②**都不会自发发生**。于是墓碑（留在归档集合里的 id）成了唯一掩码；
而「清理已删除」把墓碑摘掉的那一刻，等于**给客户端手里那份陈旧摘要解掩** ⇒ 幽灵行回血。
本插件此前谁也没发过 ①，面板那句「清完 `sessions.refresh()` 会重拉基线」在实机上不成立。

### 三轮行为

1. **删除**（`deleteArchivedSession`）在移完目录后发 `api-session/removed`；
2. **清理已删除**（`purgeTombstone`）在摘归档 id **之前**发同一帧（顺序即修复点）；
3. **启动自愈**（`planGhostRowHeal`）：每次插件启动重算「回收站有条目 ＋ 盘上无日志 ＋ 已不在归档集合」
   的 id 名单并补发帧，治**修复前就已解掩**的历史幽灵行。对客户端是幂等空操作
   （`applyMutation` 找不到该 id 就不动），会话根读不到时 fail-closed 一个都不发；
4. 墓碑因此**从「唯一掩码」降级为「帧丢了也不回血」的兜底**，删除语义与可恢复性不变；
5. 每次删除/清理的返回值都带 `clientRowRemoval`（`emitted` / `emitted-live` / `unavailable` / `failed`）
   自证帧发没发出去。

帧的载荷只有一个字符串 id（转发白名单要求参数是 lossless JSON）。**不改任何数据**：
`~/.dsh/trash/sessions/` 的副本依旧保留，移回 `originalPath` 仍可原位复活。

## live 闸（四轮修订 · 2026-10-11 · 「点清理记录又回到工作区」）

**现象**：归档 → 删除（**看着完全正常**，行被墓碑掩码按住）→ 点「清理记录」⇒ 行**当场回血**。
本机复现：`session-7cda2235…`，DSH 07:44:56 重启 → 07:45:01 该会话被续写 → 07:47:16 删除。

### 三轮为什么没修好（这才是真因）

三轮只做了「补发帧」，但**对宿主 live 注册表里的会话提前返回、一帧未发**。
而宿主会话列表对 live 会话走的是**另一条、与磁盘无关的分支**：
`sessionQuery.listSessions` 把 `ctx.sessions.list()` **全量并入**
（`dsh-session-query/lib/index.js:106-114`），`ApiSessionList.list` 再对它 `summaryFor(live)`。
⇒ 只要宿主还在跑这个会话，移走目录（乃至删掉回收站副本）都拦不住下一次 `session.list`
把它列出来，`mergeOrderedBaseline` 再插回客户端基线。**光发帧挡不住，墓碑才是当时唯一在生效的东西。**

### 四轮行为

1. `sessionRemovedNotifier`：**live 会话同样发帧**，返回值由 `'live'`（跳过）改为 `'emitted-live'`
   （已发，但**是瞬时的**）——不再把最需要发帧的那种情况当成"行本来就该留着"；
2. `isSessionLive(ctx, id)`：宿主 live 注册表判据；面缺失／抛错按**非 live** 放行
   （此处 fail-closed 会把"面暂时读不到"误判成"还在跑"，永久拒绝清理）；
3. **purge live 闸（本次修复点）**：`purgeTombstone` 在宿主仍持有该会话时**拒绝清理**、
   fail-closed 保留墓碑（掩码继续生效、行继续隐藏），并回传可操作原因
   （`session-live：请先关闭/退出该对话，或重启 DSH 让宿主释放它`）。**一个字段都不写**；
4. 删除返回值新增 `hostStillHoldsSession`（＝`clientRowRemoval === 'emitted-live'`）自证：
   该状态下墓碑**不是冗余，而是唯一还在按住那一行的东西**。

真正的解法始终在宿主侧：它 dispose 掉该会话时会自己发 `session/disposed` → 官方帧
（`dsh-api-session-controller/lib/index.js:2876-2878`），那一行才会被客户端彻底放手。
本插件能做的是**不再亲手把它解掩**，并把该事实显性化而不是静默回血。

## 清理已删除（03O01 · 2026-10-08 用户裁定「只清记录、保留回收站副本」）

墓碑是删除的**安全副作用**（不摘归档 id，被删会话就不会因客户端旧摘要而冒回侧栏），
但它同时留下两处长期脏数据：工作区表里的记账槽（宿主每次启动打一行
`session header is missing` 警告）与归档集合里的死 id。**清理＝只抹这两处登记**：

1. **摘工作区记账位**＝`WorkspaceEntity.detachSession(sessionId)`（宿主公开方法，
   内部 `mutate → table.update`，与官方 attach/detach 同一条写链）；
2. **摘归档 id**＝`restoreArchivedSession`（registry 自己的串行队列 → `setState`）。

**磁盘一个字节都不动**：`~/.dsh/trash/sessions/` 下的会话目录全部保留，
把某条目整体移回它的 `originalPath` 仍可**原位复活**（此时 id 已不在归档集合，
刷新后它直接回到侧栏工作区）。**本插件仍不提供不可逆删除**。

顺序＝先摘记账位、后摘归档 id（反之会出现「已解掩但仍被工作区挂着」的中间态）。
**三轮起**：摘归档 id 之前先发 `api-session/removed` 帧（见上文「行消失帧」），
客户端当场丢掉那一行，不再依赖面板那句「清完重拉基线」。
**四轮起**：宿主仍持有该会话（live）时**整条拒绝、保留墓碑**（见上文「live 闸」）——
此时清理＝解掩＝回血，帧挡不住。

拒绝情形：id 形状非法／在 `protectSessionIds` 里／**不在归档集合**／
**磁盘上还有会话日志**（＝那是可恢复行，该走「恢复」或「删除」，清登记等于把它丢进幽灵态）／
**宿主仍持有该 live 会话**（四轮）。

## 交接新鲜度提醒（借-09 · 2026-10-24；2026-10-28 降级为只提醒不拦截）

删除时读协作交接板的 §〇「当前交接」块，按**内容指纹**（不是 mtime）算它已停留多久；
超过 `handoffMaxStaleHours`（默认 2h）、或读不到板面／§〇 块时，删除**照常执行**，
成功结果里附 `data.handoffWarning`（含 stale_hours 与提醒文案），面板把它显示在提示行。

- **为什么不用 mtime**：板面经 consume 原子写回（tmp+rename），mtime 恒等于「最后一次任何写回」
  的时刻，「别人重排了板面但 §〇 一字未动」会被误判成新鲜。故新鲜度＝§〇 块正文的 sha256。
- **2026-10-28 之前它是硬闸**（过期即拒删）。H 裁定「这个不应该拦截」：本插件的删除是回收站式、
  **可逆的**，共享板的新鲜度不该把本地清理锁死（实测 §〇 94.2h 未动而板面其它段天天在改）；
  而且面板本来就没有 force 入口，报错让人「显式 force:true」＝死胡同。现在只剩提醒。
- `force:true`（严格布尔，仅工具面）：静默本次提醒并写 `.git/pms-guard/handoff-force.jsonl` 留痕；
  **不改变删除成败**（删除本来就照做）。
- 配置：`handoffFreshnessGate:false` 整体关提醒；`handoffBoardFile`／`handoffStateFile`／
  `handoffMaxStaleHours`／`handoffForceLedger` 可覆盖默认落点与阈值。

## 增量读取（03O05 · 2026-10-08 用户「每次打开只读新增和有变动的」）

首版每次打开面板都把**每个归档会话重读一遍**（`persistence.readFrom` ＋ 多帧 zstd 解压），
本机 32 条归档 id 全量跑一遍，肉眼可感。改成两处增量：

1. **会话索引一次成型** —— `sessionDirIndex(sessionsRoot)` 建 `sessionId → 会话目录` 的 Map。
   真正的热点在这儿：旧码 `locateSessionDir` **每调一次就 `readdirSync(sessionsRoot)` 一遍**，
   而「日志有无分档」按 id 逐个调它 ⇒ N 个归档 id 就是 N 次根目录 readdir（再乘 scope 数）。
   索引后分档变成纯内存查表，`probeSessionLog` 只 stat 那一个目录。
2. **逐行标题按指纹复用** —— `makeRowCache()` 记 `{stamp, title, titleFolded, source}`，
   指纹＝**会话日志的 mtime+size**（`probeSessionLog`）。指纹不变 ⇒ 直接复用已 fold 的标题，
   **完全跳过 readFrom 与文件兜底两趟重读**（本插件唯一的重活）；指纹一变 ⇒ 只重读那一行。

缓存是 **apply 级实例**（跨多次「打开面板」的请求存活，纯内存不落盘，宿主重启后自然重建）。
任何写操作（restore／delete／purge）走 `invalidate()` 一并清空——归档集合变了，那批指纹判定已无意义。

**头信息不缓存**（`createdAt`/`cwd`/workspace 归属）：它们来自 `persistence.list()` 与 workspaces 表，
本就是一次调用，且会随别处操作变化，缓存反而显旧。

自证计数：`meta.rowsReused` / `meta.rowsRead` 直接进 list 响应，面板标题行显示「增量：复用 N 行 · 新读 M 行」，
不靠「好像快了」的说法。

**跨打开的列表快照（2026-10-21）**：client 半在模块级保留上一次的 list 结果，重开面板先同步渲染
本地快照，再带 `If-None-Match` 后台校验；宿主对 `payload.data` 取 SHA-1 作 ETag，未变则回 `304`
（不重传行），面板提示「本地快照已复用，后台校验中…」→「列表未变（ETag 命中，0 行重传）」。
快照只在模块内存里，Ctrl+F5 后自然重建。

## 界面与工具

| 面 | 内容 |
| --- | --- |
| 侧栏面板 | 「归档对话」：标题／项目／创建时间＋「恢复」按钮＋「删除」按钮（红，二次确认）；**右下角常驻「批量管理」浮层**（与自动化任务页同款）＝抽屉里勾选多条会话、「全选当前」「批量恢复选中」「批量删除选中」（删除出红色确认条，8s 内有效；逐条复用单条路由，失败行保留勾选）；表格本身不再放勾选列；下方「已删除 N 条」区列出回收站条目与"移回此处即恢复"的原路径，每行一个「清理记录」＋区首一个「清理全部 N 条登记记录」（均二次确认，只清登记不删文件）；仅打开与操作时取数，无常驻轮询 |
| Host 路由 | `GET /api/archive-manager/list`（loopback-only，回 `rows`＋`missingLog`）；`POST /api/archive-manager/restore`；`POST /api/archive-manager/delete`；`POST /api/archive-manager/purge`（后三者＝loopback＋同源标记头 `x-dsh-archive-manager: 1`，围栏照抄 collab-board；delete/purge 另需 `confirm:true`，purge 收 `sessionIds` 数组） |
| 模型工具 | `archived_session_list`／`archived_session_restore`／`archived_session_delete`／`archived_session_purge`（JSON 信封输出，与面板同一条实现 `performDelete`／`performRestore`／`performPurge`） |

## 安装与生效

```powershell
dsh plugin --profile desktop add "link:<仓库本地路径>/plugins/dsh-archive-manager"
```

`link:` ＝ profile `node_modules\dsh-archive-manager` 是指向本目录的 junction，改源码即时可见；
但**宿主半改动必须重启 DSH 才加载**（ESM 缓存不随 toggle 清除，实测）。
client 半（面板）Ctrl+F5 即生效，不过面板的新字段（`missingLog`）要等宿主半重启后才有数据。

## 文件

| 文件 | 作用 |
| --- | --- |
| `lib/host.js` | 宿主半：路由＋模型工具＋恢复写链＋回收站删除＋墓碑清理＋日志存在性分档＋**行消失帧（发 `api-session/removed` ＋启动幽灵行自愈）＋live 闸（宿主仍持有该会话时拒绝解掩）**（全部纯函数可单测，无 bare `@deepseek-ai/*` import） |
| `lib/client.js` | 浏览器半：`window.__ModuleLoader__.load` 手写 bundle（React.createElement，无 JSX 无构建链） |
| `cordis.patch.yml` | bundle 装配行 `id: archive-manager` |
| `archive-manager.test.mjs` | 自测 50 例：假 registry 复刻编译面，锁恢复语义／幂等／并发串行／写链缺失拒绝／标题 fold／行降级／回收站语义（命名唯一化、缺日志拒绝、墓碑不摘 id、投影缓存按名与按内容两路、日志存在性分档、回收站索引、恢复守卫、list 路由端到端）／墓碑清理（记账位＋归档 id 双摘且副本保留、三条守卫、逐条处理与保护名单、purge 路由围栏）／增量读取（索引与指纹、指纹命中即复用、指纹变必重读与 retain、**list ETag 命中回 304 且不重传行**）／**行消失帧（通知器四态含 live 也发、删除即发帧、purge 先发帧后解掩的顺序断言、perform 层自动接线、幽灵行自愈名单三条判据＋根不可读 fail-closed）／live 闸（live 拒绝解掩且零写入、cold 照常、performPurge 逐条接线、删除自证 hostStillHoldsSession）／客户端批量面（右下角 FAB＋drawer、红色确认条、表格内无勾选列、批量不再走原生 confirm）** |

## 已知边界

- 宿主升级若把写链成员真改成 `#private` ⇒ 插件**拒绝并报错**（不绕闸直写），等官方补 `unarchive` 后本插件应退役。
- 删除**不摘工作区记账位**（见上节）⇒ 宿主启动日志会出现该会话的 `session header is missing` **warn**；这是设计选择，不是故障。
- 删除只覆盖**已归档**会话：非归档会话要删，先在侧栏右键归档（面板与工具都会以此拒绝并给提示）。
- 墓碑默认长驻 `archivedSessionIds`（安全侧的选择）；要清掉走「清理已删除」按钮／`archived_session_purge`
  （走官方写链，见上节），**不要**手工编辑 `workspace.json`——那会绕过 registry 写链并与内存态分叉。
- 删除不回收 `sessions/<项目目录>/` 空目录（宿主按需重建，留空目录无害）。
- 投影缓存按名命中的是 `<sessionId>.json`（含 `<id>.json.*`）；若未来宿主换命名，按内容扫描兜底仍生效。
- 面板内「归档」（反向操作）＝范围外；**不可逆删除（purge）＝范围外**，本插件只有回收站语义。
- **活体实测（2026-09-30 起）**：本机 build 的 `sessionPersistence` 服务对象**无 `readFrom`、无 `load`**
  （`meta.persistenceHasReadFrom:false`）⇒ 标题/头信息实际全走文件兜底链（`row.source:"file"`），功能正确。
- **四轮改动待重启点验**（2026-10-11，本轮修复）：宿主半改动须重启 DSH 才加载；点验项＝
  ①归档→删除后侧栏那一行**当场消失**（即便切到「全部对话（显示已归档）」也不见）
  ②在宿主**仍持有该会话**时点「清理记录」⇒ **明确拒绝并提示先关闭该对话**，墓碑保留、行不回来
  ③关闭该对话（或重启 DSH）后再点「清理记录」⇒ 登记抹净、行不再出现
  ④重启后启动自愈把修复前留下的幽灵行一并收掉。
- **已知残留（本机现状，四轮未消）**：`session-7cda2235…` 的登记已在修复前被清（归档 id 与记账位
  都已摘），因此 live 闸**管不到它**——它在客户端基线里、且宿主当时仍持有该会话。
  按 README 的恢复指引把 `~/.dsh/trash/sessions/20261011-074716-session-7cda2235…/`
  整体移回其 `originalPath`（＝`…/sessions/--C-Users-<用户名>-.dsh-<INTERNAL_ROOT>--/session-<sid>…`），
  该会话即可**原位复活**（此时有日志，插件会重新列出它、可正常「删除」），删完再清登记即彻底干净。
- **三轮改动待重启点验**（2026-10-11）：点验项＝
  ①归档→删除后侧栏那一行**当场消失**（即便切到「全部对话（显示已归档）」也不见）
  ②点「清理记录」后**不会**回血到工作区／未分组
  ③重启后启动自愈把修复前留下的幽灵行（`session-da8f184e…`、`session-45827009…`）一并收掉。
- **二轮改动待重启点验**：点验项＝①删除后侧栏工作区**不再**多出该会话
  ②面板可恢复表里不再有它、改在「已删除」区列出回收站原路径 ③把回收站目录移回后它回到可恢复表、点「恢复」即归位。

> AI生成
