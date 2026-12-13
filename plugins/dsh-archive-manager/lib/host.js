/**
 * dsh-archive-manager — Host half.
 *
 * DSH's official surface can archive a session (workspace.archiveSession) but offers
 * NO way to list or restore archived sessions: `unarchive` exists only as a dangling
 * comment ("a future unarchive restores its position",
 * dsh-host-apiproxy/lib/types/api/workspace.d.ts:110). This plugin restores the
 * missing half WITHOUT bypassing the write chain: every mutation goes through
 * WorkspaceRegistry's own serialized queue (enqueueOperation → setState), the exact
 * path archiveSession uses. Because setState writes the domain global, the existing
 * `domain/changed` listener inside dsh-host-apiproxy (lib/index.js:3644-3671) emits
 * `host/archived-sessions-changed` to every connected client, so the sidebar updates
 * live — no reload, no monkey-patching, no editing storages/workspace.json.
 *
 * Surfaces:
 *  - GET  /api/archive-manager/list    loopback-only; archived rows with folded titles
 *    (+ data.missingLog: archived ids whose session log is gone — disclosed, never listed
 *     as a restorable row)
 *  - POST /api/archive-manager/restore same-origin write fence (mirrors collab-board)
 *  - POST /api/archive-manager/delete  same fence + confirm:true; 回收站式删除（2026-10-05 00O14）
 *  - archived_session_list / archived_session_restore / archived_session_delete agent tools
 *
 * 删除的**墓碑语义**（二轮·2026-10-05，用户实机点验报障后修）：删除**只移目录、不摘归档 id**。
 * 归档集合是侧栏唯一的隐藏掩码，而冷会话在客户端的那份摘要永远等不到移除帧（宿主只在
 * session/disposed 时发 api-session/removed）⇒ 摘掉 id 会让被删会话重新出现在工作区列表里。
 * 取证与取舍详见 deleteArchivedSession 的文档注释。
 *
 * **行消失帧**（三轮·2026-10-11，用户实机点验再报「归档后删除又回到工作区」后修）：
 * 墓碑只是**兜底掩码**，客户端那份陈旧摘要本身并没有消失——`archived_session_purge`
 * （清理记录）摘掉墓碑的那一刻，侧栏立刻回血出幽灵行（实测落在「未分组」）。根因＝
 * 侧栏行的唯一来源是客户端会话列表基线，而它只被两件事纠正：① 官方转发事件
 * `api-session/removed`（客户端 `sessions.handleSessionRemoved` → 记 remove 变更、丢弃
 * 该行）；② 一次完整 `session.list` 刷新（`mergeOrderedBaseline` 会剔除基线里没有的身份）。
 * 冷会话的日志被移走后**两者都不会自发发生**，本插件以前谁也没发过 ①。
 * 现在删除与清理都在改完盘/写链后**主动发这一帧**（sessionRemovedNotifier），墓碑降级为
 * 「帧丢了也不回血」的兜底。常驻（live）会话**也发**——四轮修：三轮曾对 live 会话跳过
 * 发帧，恰恰是本轮「点清理记录又回到工作区」的直接原因（宿主会话列表无视磁盘、每次刷新
 * 都会把 live 会话重新列出）。详见 sessionRemovedNotifier 与 purgeTombstone 的注释。
 *
 * No bare @deepseek-ai/* imports on purpose (a linked local package cannot bare-import
 * them through realpath resolution): tool definitions are plain JSON-Schema objects.
 *
 * 重启点验修复（2026-09-30）：cordis 只把 **inject 声明过**的服务挂进 ctx——首版只声明
 * webServer，`ctx.get('sessionPersistence')` 落空导致面板标题/时间/项目全空；工具输出里的
 * undefined 字段又撞 tools 层 lossless-JSON 校验（"value is not lossless JSON"）。
 * 现在＝依赖面显式（workspaceRegistry＋sessionPersistence）＋出口统一 toLosslessJson。
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
function readConfigField(field, fallback) {
  if (field === undefined) return fallback
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') return field.get()
  return field
}

export const inject = ['webServer', 'workspaceRegistry', 'sessionPersistence', 'sessions']

export const ARCHIVE_MANAGER_API_PREFIX = '/api/archive-manager'

/** Effective settings resolved from the Loader-provided config. */
function settings(config) {
  return {
    enabled: readConfigField(config?.enabled, true),
    listCacheMs: readConfigField(config?.listCacheMs, 5_000),
    sessionsRoot: readConfigField(config?.sessionsRoot, undefined) ?? defaultSessionsRoot(),
    trashRoot: readConfigField(config?.trashRoot, undefined) ?? defaultTrashRoot(),
    projectionCacheRoot: readConfigField(config?.projectionCacheRoot, defaultProjectionCacheRoot()),
    protectSessionIds: readConfigField(config?.protectSessionIds, []) ?? [],
    // 借-09 交接新鲜度提醒：三个旋钮＋一个总开关（关提醒＝显式 false，缺省为开；2026-10-28 起不再拦截删除）。
    handoffFreshnessGate: readConfigField(config?.handoffFreshnessGate, true),
    handoffBoardFile: readConfigField(config?.handoffBoardFile, undefined) ?? defaultHandoffBoardFile(),
    handoffStateFile: readConfigField(config?.handoffStateFile, undefined) ?? defaultHandoffStateFile(),
    handoffMaxStaleHours: readConfigField(config?.handoffMaxStaleHours, HANDOFF_MAX_STALE_HOURS),
    handoffForceLedger: readConfigField(config?.handoffForceLedger, undefined) ?? defaultHandoffForceLedger(),
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in archive-manager.test.mjs; no ctx required)
// ---------------------------------------------------------------------------

/**
 * Whether a WorkspaceRegistry exposes the runtime write-chain members this plugin
 * needs. They are TS-private (compile-time only) but plain prototype members in
 * the compiled JS; refuse loudly if a future build ever makes them #private.
 */
export function registryRestoreSurface(registry) {
  return registry !== undefined && registry !== null
    && typeof registry.enqueueOperation === 'function'
    && typeof registry.requireState === 'function'
    && typeof registry.setState === 'function'
}

/**
 * Remove one id from the archive set INSIDE the registry's own operation queue.
 * Mirrors the official archiveSession semantics (README zh §隐藏、恢复会话):
 * unarchiving only removes the id, keeps workspace accounting, and an id that is
 * not archived resolves without writing.
 * @returns { changed, archivedSessionIds } — the full updated archive set.
 */
export async function restoreArchivedSession(registry, sessionId) {
  if (!registryRestoreSurface(registry)) {
    throw new Error('workspace registry does not expose the restore surface (enqueueOperation/requireState/setState)')
  }
  return await registry.enqueueOperation(async () => {
    const state = registry.requireState()
    const archived = state.archivedSessionIds
    if (!archived.includes(sessionId)) {
      return { changed: false, archivedSessionIds: [...archived] }
    }
    const next = archived.filter((id) => id !== sessionId)
    await registry.setState({ ...state, archivedSessionIds: next })
    return { changed: true, archivedSessionIds: next }
  })
}

/** Fold the latest `session/title` event; undefined when the log carries none. */
export function foldSessionTitleFromEvents(events) {
  let title
  for (const event of events ?? []) {
    if (event?.type === 'session/title' && typeof event?.data?.title === 'string' && event.data.title !== '') {
      title = event.data.title
    }
  }
  return title
}

/** Deterministic fallback title: first human text, capped (mirrors the GUI heuristic). */
export function fallbackTitleFromEvents(events) {
  for (const event of events ?? []) {
    if (event?.type !== 'user/message') continue
    if (event?.data?.synthetic === true || event?.data?.source === 'agent.inject') continue
    const content = event?.data?.content
    const blocks = Array.isArray(content) ? content : [content]
    for (const block of blocks) {
      const text = typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''
      const trimmed = text.trim()
      if (trimmed !== '') return trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Filesystem fallback reader（2026-09-30 二修）
//
// 活体取证：`session.v4.jsonl.zstd` 是**多帧 zstd 流**（header 帧＋每批 append 一帧），
// 一次性 zstdDecompressSync 只吐出第一帧＝header 行 ⇒ 标题事件全在后续帧里读不到。
// 服务面（sessionPersistence.readFrom）本应正确解码；上一轮证明它在插件 ctx 里拿不到/
// 不回数据，故本插件自带按 magic 扫帧的只读兜底——只读会话日志，绝不写任何宿主文件。
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 多帧 zstd→全文（magic 扫描逐帧解，伪命中帧解出非 JSON 行自动丢弃）；非 zstd 输入按 utf8 直返。 */
export function decodeZstdFrames(buffer) {
  if (buffer.length < 4 || !buffer.subarray(0, 4).equals(ZSTD_MAGIC)) return buffer.toString('utf8')
  const chunks = []
  for (let at = buffer.indexOf(ZSTD_MAGIC, 0); at !== -1; at = buffer.indexOf(ZSTD_MAGIC, at + 4)) {
    try {
      const text = zlib.zstdDecompressSync(buffer.subarray(at)).toString('utf8')
      if (text !== '') chunks.push(text)
    } catch { /* 压缩体内伪 magic：解不动就跳过 */ }
  }
  return chunks.join('')
}

/** jsonl 全文→{ header, events }：header 行＝{type:'session',…}，其余为事件行。 */
export function parseSessionLogText(text) {
  let header
  const events = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let parsed
    try { parsed = JSON.parse(trimmed) } catch { continue }
    if (parsed?.type === 'session' && parsed.id !== undefined && header === undefined) header = parsed
    else if (parsed?.type !== undefined && parsed.seq !== undefined) events.push(parsed)
  }
  events.sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0))
  return { header, events }
}

/** 在 sessions 根的各 scope 目录下按 sessionId 子目录定位会话**目录**（目录名＝原始 id，实测成立）。 */
export function locateSessionDir(sessionsRoot, sessionId) {
  let scopes
  try { scopes = fs.readdirSync(sessionsRoot, { withFileTypes: true }) } catch { return undefined }
  for (const scope of scopes) {
    if (!scope.isDirectory()) continue
    const candidate = path.join(sessionsRoot, scope.name, sessionId)
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate
    } catch { /* 该 scope 无此会话 */ }
  }
  return undefined
}

/** 会话日志文件＝会话目录下两种已知编码之一（zstd 优先）；目录不存在返回 undefined。 */
export function locateSessionLogFile(sessionsRoot, sessionId) {
  const dir = locateSessionDir(sessionsRoot, sessionId)
  if (dir === undefined) return undefined
  for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
    const candidate = path.join(dir, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* 两种编码都没有 */ }
  }
  return undefined
}

/** 默认会话根（DSH_HOME 优先链同宿主 dsh-home-paths 口径）。 */
export function defaultSessionsRoot(env = process.env) {
  const home = env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'sessions')
}

/** 文件兜底读：header＋events 一次到位；找不到文件返回 undefined（不抛）。 */
export function readFileSessionLog(sessionsRoot, sessionId) {
  const file = locateSessionLogFile(sessionsRoot, sessionId)
  if (file === undefined) return undefined
  return parseSessionLogText(decodeZstdFrames(fs.readFileSync(file)))
}

// ---------------------------------------------------------------------------
// 回收站式删除（2026-10-05 · 00O14；用户裁定语义；二轮 2026-10-05 修订＝墓碑式）
//
// 取证结论（决定实现形态，勿凭想象改）：
//  · 官方**没有**会话删除写链。workspace 域只有 archiveSession（归档）与 workspace.delete
//    （注销**工作区**：dsh-workspace/lib/index.js:518-553 只动 workspaceIds 与 workspaces 表，
//    d.ts 明文 "The directory, every user file, and every session log remain untouched"）；
//    SessionPersistence 抽象面（dsh-session-persistence/lib/types/index.d.ts:60-188）只有
//    locate/create/append/prepare/load/inspect/readFrom/list/listSnapshots，**无 delete**。
//  · 故「删除对话」只能由本插件自己动会话目录；官方唯一相关写链＝归档集合。
//  · 语义＝**回收站式**（不提供不可逆删除）：整目录移到
//    `<DSH_HOME>/trash/sessions/<YYYYMMDD-HHmmss>-<id>/` 并留 trash.json 恢复指引。
//  · **故意不摘工作区记账位**（workspaces 表记录里的 sessionIds）：① 记账位是**表**字段而非
//    global state，写它要离开本插件一直复用的 setState 单写链（bootstrap 才用 table.update）；
//    ② 留着它＝目录移回即**原位复活**，与 archive→unarchive 保位的官方语义同向；
//    ③ 代价仅为宿主启动时 reportFilteredCandidates()（dsh-workspace/lib/index.js:709-719）
//    每个已删会话一行 "session header is missing" 警告——validateStoredState(:644-668) 不校验此项。
// ---------------------------------------------------------------------------

const TRASH_NOTE = 'trash.json'

/** 回收站根：`<DSH_HOME>/trash/sessions`（与 sessions 根同源推导，便于手动恢复）。 */
export function defaultTrashRoot(env = process.env) {
  const home = env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'trash', 'sessions')
}

/** 投影缓存根：会话标题/行的折叠缓存（删除时应一并搬走）。 */
export function defaultProjectionCacheRoot(env = process.env) {
  const home = env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'session_projcache', 'sessions')
}

/** 会话 id 形状闸：目录名即 id，必须单段安全文件名字符、无上跳。 */
export function isSafeSessionId(value) {
  return typeof value === 'string'
    && value.length > 0 && value.length <= 200
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
    && !value.includes('..')
}

/**
 * 回收站目标目录 `<trashRoot>/<YYYYMMDD-HHmmss>-<sessionId>`（同名冲突补 -2/-3…）。 */
export function trashTargetDir(trashRoot, sessionId, now = Date.now()) {
  const date = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  const base = `${stamp}-${sessionId}`
  let candidate = path.join(trashRoot, base)
  for (let n = 2; n < 1000 && fs.existsSync(candidate); n += 1) candidate = path.join(trashRoot, `${base}-${n}`)
  return candidate
}

/** 移动目录/文件；跨卷（EXDEV）退化为递归拷贝＋删源（回收站与 sessions 可能不同盘）。 */
export function moveDir(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.renameSync(source, target)
    return 'rename'
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    fs.cpSync(source, target, { recursive: true, errorOnExist: true, force: false })
    fs.rmSync(source, { recursive: true, force: true })
    return 'copy'
  }
}

/**
 * 把会话目录整目录移入回收站并写恢复指引。**只动文件系统**——归档集合由调用方随后的
 * registry 写链处理（失败即抛，绝不半途改记账）。
 * @returns { source, target, mode, noteWritten, noteError } — mode＝rename（同卷）/copy（跨卷）。
 *
 * ⚠️ 指引文件写失败**不能只留沉默**（2026-10-25 · B-P2·L210）：
 * `readTrashIndex` 以 `trash.json` 为唯一键源，缺指引的目录会被它静默跳过 ⇒ 盘上有一份
 * 「已在回收站、索引里却没有」的会话，面板「移回」只会抛 trash-entry-not-found，
 * 用户看到的却是「回收站里没有这条」，而数据其实好好躺在那儿。删除动作本身仍返回 ok，
 * 所以这条失败必须由返回值显式带出（noteWritten / noteError），再由调用方并进结果告知用户。
 */
export function trashSessionDir(sessionsRoot, trashRoot, sessionId, now = Date.now()) {
  if (!isSafeSessionId(sessionId)) throw new Error(`unsafe-session-id: ${JSON.stringify(sessionId)}`)
  const source = locateSessionDir(sessionsRoot, sessionId)
  if (source === undefined) throw new Error('session-log-not-found')
  const target = trashTargetDir(trashRoot, sessionId, now)
  const mode = moveDir(source, target)
  let noteWritten = false
  let noteError = ''
  try {
    fs.writeFileSync(path.join(target, TRASH_NOTE), JSON.stringify({
      sessionId,
      deletedAt: new Date(now).toISOString(),
      originalPath: source,
      movedBy: 'dsh-archive-manager (trash semantics)',
      restore: `把本目录整体移回 ${source} 即恢复（工作区记账位未动，会话回原位）`,
    }, null, 2), 'utf8')
    noteWritten = true
  } catch (error) {
    noteError = error instanceof Error ? error.message : String(error)
  }
  return { source, target, mode, noteWritten, noteError }
}

/** 回滚一次 trashSessionDir（registry 写链失败时用）：先摘指引文件，再整体移回原位。 */
export function rollbackTrashedSession(entry) {
  if (entry === undefined) return false
  try { fs.rmSync(path.join(entry.target, TRASH_NOTE), { force: true }) } catch { /* 指引本就不在 */ }
  moveDir(entry.target, entry.source)
  return true
}

/**
 * **从回收站恢复**（2026-10-22 加）：把 `trash.json` 指名的回收站目录整体移回 originalPath。
 *
 * 语义边界（与既有三动作对齐，不越界）：
 *   · **只动文件系统**，不碰归档集合 ⇒ 移回后该 id 仍在 archivedSessionIds 里，
 *     侧栏继续隐藏它，面板把它从「已删除」区挪回可恢复行，用户再点「恢复」才真正归位。
 *     ——这是刻意的**两步**：合并成一步会把"移回"和"解掩"绑死，移回成功但解掩失败时
 *     行就半途露在侧栏（2026-10-11 的回血事故正是解掩早于放手）。
 *   · **不覆盖**：目标路径已存在（会话正被占用／同名会话已回来）一律拒绝，
 *     绝不 rm -rf 一个可能是活会话的目录——回收站副本留着，用户可以手工处理。
 *   · 指引文件缺失／坏 JSON ⇒ 拒绝并说明，不猜路径。
 *   · 移回后回收站目录自然消失（rename）或留空（跨卷 copy 后删源）；指引文件随之带走。
 *
 * @returns { ok, sessionId, trashDir, restoredTo, moveMode, nextStep }
 */
export function restoreTrashedSession(trashRoot, options) {
  const { sessionId, now = Date.now() } = options ?? {}
  if (!isSafeSessionId(sessionId)) throw new Error(`unsafe-session-id: ${JSON.stringify(sessionId)}`)

  const index = readTrashIndex(trashRoot)
  const entry = index.get(sessionId)
  if (entry === undefined) {
    throw new Error('trash-entry-not-found（回收站里没有这条的指引文件；若目录被手工挪走，请按原路径手工移回）')
  }
  const { trashDir, originalPath } = entry
  if (typeof originalPath !== 'string' || originalPath === '') {
    throw new Error('trash-note-missing-originalPath（指引里没有原路径，不敢猜目标）')
  }
  if (!fs.existsSync(trashDir)) throw new Error('trash-dir-gone（回收站目录已不在：可能已被手工移回或删除）')
  if (fs.existsSync(originalPath)) {
    // 绝不覆盖：那可能是一个正在用的活会话目录。
    throw new Error('restore-target-occupied（原路径已存在，拒绝覆盖；请确认该会话是否已自行回来，或手工处理）')
  }

  const mode = moveDir(trashDir, originalPath)
  // 移回成功＝回收站索引里这条自动消失（readTrashIndex 下次读不到了）；指引文件随之带走。
  return {
    sessionId,
    restoredFrom: trashDir,
    restoredTo: originalPath,
    moveMode: mode,
    logPresent: true,
    // 关键：仍在归档集合里 ⇒ 侧栏继续隐藏，须再点「恢复」归位（两步，不自动解掩）。
    stillArchived: true,
    nextStep: '已移回原位，本面板会把它列回「可恢复」区；点「恢复」才真正取消归档、回到侧栏。',
  }
}

/**
 * 投影缓存条目随删除一并移入回收站。
 * **命名真源**（活体取证 2026-10-05，首版败因）：缓存文件名就是 `<sessionId>.json`，
 * 而文件内容里**不含**会话 id（只有 identity.createdAt/cwd 与投影行）⇒ 首版"按内容命中"
 * 永远匹配不上，缓存条目全部滞留，被删会话仍会以旧标题/旧元数据被服务。
 * 现＝**先按文件名精确命中**（`<id>.json`／`<id>.json.*`），只对别的名字退化为内容扫描；
 * budgetBytes 仍只约束内容扫描，防大目录打爆。
 *
 * B-P3 L364：预算花完后剩余文件原来是 `continue` 了事——既不搬也不报，
 * 于是「清理是否清干净」成了只有实现者知道的隐含上限（无主残留静默留盘）。
 * 现在把因预算未扫描的文件记进 `skipped`（文件名＋大小），调用方据此能如实回传。
 * 返回仍是数组（既有 `moved.push`／`.length` 用法不变），额外挂了 `skipped` 属性。
 */
export function relocateProjectionCache(projCacheRoot, sessionId, targetTrashDir, budgetBytes = 8 * 1024 * 1024) {
  const moved = []
  const skipped = []
  moved.skipped = skipped
  let entries
  try { entries = fs.readdirSync(projCacheRoot, { withFileTypes: true }) } catch { return moved }
  let spent = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const from = path.join(projCacheRoot, entry.name)
    const byName = entry.name === `${sessionId}.json` || entry.name.startsWith(`${sessionId}.json.`)
    try {
      if (byName) {
        moveDir(from, path.join(targetTrashDir, `projcache-${entry.name}`))
        moved.push(entry.name)
        continue
      }
      const size = fs.statSync(from).size
      if (spent + size > budgetBytes) {
        // 预算耗尽：这个文件本轮没被扫描（因而无法判定是否属于本会话）。
        // 必须记下来，否则残留与否只有实现者知道。
        skipped.push({ name: entry.name, size })
        continue
      }
      spent += size
      if (!fs.readFileSync(from, 'utf8').includes(sessionId)) continue
      moveDir(from, path.join(targetTrashDir, `projcache-${entry.name}`))
      moved.push(entry.name)
    } catch { /* 单个缓存条目失败不影响删除 */ }
  }
  return moved
}


/**
 * 造一个「让客户端立刻放手这一行」的回调（2026-10-11 三轮修）。
 *
 * 侧栏行的唯一来源是**客户端会话列表基线**，它只被两件事纠正：
 *  ① 官方转发事件 `api-session/removed`（`dsh-api-remotes` 白名单第 18 项；宿主自身只在
 *     `session/disposed` 时发，客户端 `sessions.handleSessionRemoved(id)` 会记一条 remove
 *     变更并丢弃该行）；
 *  ② 一次完整 `session.list` 刷新（`mergeOrderedBaseline` 明确「基线里没有的身份即删除」）。
 * 冷会话的目录被移走后 ①②都不会自发发生 ⇒ 客户端手里那份摘要会一直留在侧栏，
 * 此刻摘掉归档 id（清理墓碑）就等于给它解掩＝**已删对话回到工作区**（本轮报的障）。
 *
 * **四轮修（本轮实机复现的唯一败因）**：三轮版对 `ctx.sessions.get(id) !== undefined` 的会话
 * **直接不发帧**（`'live'` 分支），理由是"它的行本来就该留着"。这个前提在删除/清理路径上
 * **恰好不成立**，方向正好相反：
 *  · 宿主 `ApiSessionList.list` 对 live 会话走 `summaryFor(live)`，而 `sessionQuery.listSessions`
 *    把 `ctx.sessions.list()` **全量并入**（`dsh-session-query/lib/index.js:106-114`）——
 *    **与磁盘无关**。即：只要宿主 live 注册表里还有它，移走目录（乃至删掉回收站副本）也拦不住
 *    下一次 `session.list` 把它列出来（`mergeOrderedBaseline` 再插回基线 ⇒ 行回血）。
 *  · 本机时间线正好命中：DSH 07:44:56 重启 → 该会话 07:45:01 被续写（**仍在 live 注册表里**）
 *    → 07:47:16 归档后删除 ⇒ 通知器返回 `'live'`、**一帧未发** → 墓碑掩码按住行、看着一切正常
 *    → 点「清理记录」解掩 ⇒ 行当场回血（截图那条「修复对话归档后删除会重新回…」）。
 * 所以删除/清理路径**必须**对 live 会话也发帧。发完仍可能被下一次 `session.list` 列回，
 * 故 purge 侧另加一道 fail-closed 闸（见 purgeTombstone 的 session-live 闸），不靠帧单点兜底。
 *
 * @returns (sessionId) => 'emitted' | 'emitted-live' | 'unavailable' | 'failed'
 *   'emitted-live'＝帧已发，但宿主注册表仍持有该会话（**帧是瞬时的**）——调用方据此
 *   拒绝解掩并把事实回传，不静默。
 */
export function sessionRemovedNotifier(ctx) {
  return (sessionId) => {
    try {
      const live = ctx?.sessions?.get?.(sessionId) !== undefined
      if (typeof ctx?.emit !== 'function') return 'unavailable'
      // 白名单事件的参数必须是 lossless JSON（sessionId 是字符串，天然满足）。
      ctx.emit('api-session/removed', sessionId)
      return live ? 'emitted-live' : 'emitted'
    } catch (error) {
      try { ctx?.logger?.warn?.(`archive-manager: emitting api-session/removed for '${sessionId}' failed: ${String(error)}`) } catch { /* 日志面本身不可用：静默 */ }
      return 'failed'
    }
  }
}

/**
 * 宿主 live 注册表是否仍持有该会话。
 * 决定两件事：① 消失帧是否只是瞬时的；② purge 能否解掩（live 时解掩＝必然回血）。
 * 面缺失/抛错一律按**非 live** 处理（放行），与 purge 其余闸的 fail-closed 取向相反——
 * 这里 fail-closed 会把「面暂时读不到」误判成「还在跑」而永久拒绝清理。
 */
export function isSessionLive(ctx, sessionId) {
  try {
    return ctx?.sessions?.get?.(sessionId) !== undefined
  } catch {
    return false
  }
}

/**
 * 一次性**幽灵行自愈名单**（2026-10-11 三轮修的补丁补丁）。
 *
 * 修好「发帧」之后，新发生的删除/清理都会当场让客户端放手；但**修复前已经解掩**的那些 id
 * （客户端手里还攥着陈旧摘要、盘上日志已在回收站、归档集合里已无它）仍然赖在侧栏，
 * 且宿主侧已经**没有任何记录**能识别它们（live store 与 persistence 都不含）。
 * 唯一现成的判据＝回收站索引：`readTrashIndex` 的每个条目都带 sessionId，
 * 三条同时成立即幽灵：① 回收站里有条目 ② 会话根读得到且该 id 盘上**无日志**
 * ③ 已不在归档集合（还在＝墓碑掩码生效，行本就不该动，交给删除/清理时的帧）。
 * 补发一帧 `api-session/removed` 对客户端是幂等空操作（`applyMutation` 找不到该 id 就不动），
 * 故此名单可以放心在每次启动时重算。
 * @returns { string[] } 待补发行消失帧的 session id
 */
export function planGhostRowHeal(trashRoot, sessionsRoot, archivedSessionIds) {
  const archived = new Set((archivedSessionIds ?? []).map(String))
  const ghosts = []
  for (const id of readTrashIndex(trashRoot).keys()) {
    if (archived.has(id)) continue
    if (probeSessionLogPresence(sessionsRoot, id) !== 'absent') continue
    ghosts.push(id)
  }
  return ghosts
}

/**
 * 清理一个**墓碑**（2026-10-08 · 03O01，用户裁定「只清记录、保留回收站副本」）：
 * 把删除留下的登记痕迹彻底抹平，**不动磁盘上的任何会话数据**。
 *
 * 做两件事，各走各的官方写链（绝不直写 workspace.json / workspaces 表）：
 *  ① **摘工作区记账位**＝`WorkspaceEntity.detachSession(sessionId)`（宿主公开方法，
 *    内部 `mutate → table.update`，与官方 attach/detach 同链）；
 *  ② **摘归档 id**＝`restoreArchivedSession`（registry 自己的串行队列 → setState）。
 *
 * 为什么需要它：墓碑是删除的**安全副作用**（不摘 id 就不会因客户端旧摘要而冒出幽灵行），
 * 但它同时留下两处长期脏数据——工作区表里的记账槽（宿主每次启动打一行
 * "session header is missing" 警告）与归档集合里的死 id。本操作只清这两处。
 *
 * 顺序＝**先摘记账位、后摘归档 id**：反过来会出现一个中间态（已解掩但仍被工作区挂着），
 * 而客户端那份陈旧摘要在下一次 `session.list` 刷新（面板清完会主动触发）时即被丢弃。
 *
 * 2026-10-11 三轮修：上面那句「陈旧摘要会被下一次刷新丢弃」在实机上**不成立**——客户端
 * 不会自己刷新，于是解掩＝幽灵行回血。故本函数在摘归档 id **之前**先发
 * `api-session/removed`（`options.notifySessionRemoved`，由 sessionRemovedNotifier 造），
 * 让客户端当场丢掉这一行；帧发不出去时（客户端未连/面缺失）记进返回值，不静默。
 *
 * **2026-10-11 四轮修（本轮报障的唯一败因，补上三轮漏掉的那一半）**：光发帧**不够**。
 * 只要宿主 live 注册表仍持有该会话（`ctx.sessions.get(id) !== undefined`），下一次
 * `session.list` 就会经 `sessionQuery.listSessions` 的 `ctx.sessions.list()` 全量分支把它
 * 重新列出（与磁盘无关），`mergeOrderedBaseline` 再插回客户端基线 ⇒ **解掩后必然回血**。
 * 本机时间线：DSH 07:44:56 重启 → 会话 07:45:01 被续写（仍在 live 表里）→ 07:47:16 归档后
 * 删除（通知器按三轮逻辑判 `'live'`、一帧未发）→ 点「清理记录」解掩 → 行当场回血。
 * 故新增 **session-live 闸**：`options.isSessionLive(sessionId) === true` 时**拒绝清理**，
 * 保留墓碑（掩码继续生效、行继续隐藏），并回传可操作原因——因为此时无论发不发帧、
 * 摘不摘 id，只要宿主还在跑这个会话，行就会回来。这是**唯一**能杜绝回血的闸门：
 * 真正的解法是宿主自己 dispose 掉该会话（届时它自己会发 `session/disposed` → 官方帧）。
 *
 * 闸门：id 形状 → 保护名单 → **必须在归档集合里** → **磁盘上不得还有会话日志**
 * （还有日志＝那是可恢复行，该走「恢复」或「删除」，清掉登记等于把它丢进幽灵态）
 * → **宿主不得仍持有该 live 会话**（四轮新增，见上）。
 * **回收站目录一律保留**（用户可手工移回），本函数不删任何文件。
 */
export async function purgeTombstone(registry, sessionId, options = {}) {
  if (!isSafeSessionId(sessionId)) throw new Error(`unsafe-session-id: ${JSON.stringify(sessionId)}`)
  if (!archivedIdList(registry).includes(sessionId)) {
    return { sessionId, purged: false, reason: 'not-archived（该 id 不在归档集合里，无需清理）' }
  }
  // 四轮闸：宿主仍在跑这个会话 ⇒ 清理＝解掩＝回血。fail-closed 保留墓碑，附可操作指引。
  if (typeof options.isSessionLive === 'function' && options.isSessionLive(sessionId) === true) {
    return {
      sessionId,
      purged: false,
      reason: 'session-live（宿主仍在运行该会话：此时清理＝摘掉归档掩码，而宿主会话列表每次刷新都会把它重新列出 ⇒ 已删对话立刻回到工作区。请先关闭/退出该对话（或重启 DSH 让宿主释放它），再清理记录）',
      clientRowRemoval: options.notifySessionRemoved?.(sessionId) ?? 'unavailable',
      archiveIdKeptAsTombstone: true,
    }
  }
  if (options.sessionsRoot !== undefined) {
    const _logState = probeSessionLogPresence(options.sessionsRoot, sessionId)
    if (_logState === 'present') {
      throw new Error('session-log-present（该会话仍可恢复：请先「恢复」或「删除」，再清理记录）')
    }
    if (_logState === 'unknown') {
      throw new Error('log-presence-unknown（会话根目录读取失败，无法确认日志是否仍在盘；purge 拒绝执行以防误删可恢复数据）')
    }
  }
  const workspaceSlotsDetached = []
  for (const entity of registry.list?.() ?? []) {
    const accounted = entity?.record?.sessionIds ?? entity?.sessionIds ?? []
    if (!accounted.some((id) => String(id) === sessionId)) continue
    if (typeof entity.detachSession !== 'function') continue
    await entity.detachSession(sessionId)
    workspaceSlotsDetached.push(String(entity.id))
  }
  // 先让客户端放手这一行，再解掩——否则「已删对话回到工作区」（2026-10-11 实机复现）。
  const clientRowRemoval = options.notifySessionRemoved?.(sessionId) ?? 'unavailable'
  const restored = await restoreArchivedSession(registry, sessionId)
  return {
    sessionId,
    purged: true,
    archiveIdRemoved: restored.changed,
    workspaceSlotsDetached,
    clientRowRemoval,
    trashCopyKept: true,
    restore: '回收站副本仍在（~/.dsh/trash/sessions/）：把对应目录整体移回它的 originalPath 即可原位复活；'
      + '此时 id 已不在归档集合，刷新后它会直接回到侧栏工作区。',
  }
}


/**
 * 删除一个**已归档**会话（回收站语义）＝**只移目录**，归档 id 留在集合里当**墓碑**。
 *
 * 二轮修订（2026-10-05 用户实机点验报障「删除后在侧栏工作区里又出现」）：
 * 侧栏对会话的可见性掩码只有一条＝`archivedSessionIds`（客户端 sessionVisible：
 * `!archived.has(session.id)`）；而客户端会话列表对**冷会话**只吃基线快照——宿主只在
 * `session/disposed`（活会话销毁）时发 `host/session-removed`，日志被移走的冷会话那份
 * 旧摘要**永远等不到移除帧**。首版「删除＝移目录＋摘归档 id」恰好把唯一那层掩码撕掉，
 * 旧摘要立刻以"未归档"的姿态回到侧栏（工作区记账位里还留着它，或落到「未分组」）
 * ——这就是被报的缺陷。二轮修法：
 *   · 目录整移回收站（可手动移回原路径）；
 *   · id **留在归档集合**＝侧栏继续隐藏它（墓碑）；
 *   · 面板按 partitionArchivedByLogPresence 把墓碑从可恢复行里筛掉，改在
 *     `data.missingLog` 披露（不静默丢），并给出回收站里的原路径；
 *   · 回收站目录移回原路径 ⇒ 日志回来 ⇒ 它重新出现在面板里，点「恢复」即原位复活。
 * 删除因此是**单步文件系统操作**（无"写链失败"半途窗口），也无需回滚。
 * 契约闸＝该 id 必须在归档集合里（否则删完真会露出幽灵行），此处再防一手。
 * 工作区记账位照旧**故意保留**（移回即原位复活）。
 * 2026-10-11 三轮修：删除后**主动发 `api-session/removed`**（`options.notifySessionRemoved`），
 * 让侧栏那一行当场消失——墓碑从此只是「帧丢了也不回血」的兜底，而不是唯一掩码。
 * 2026-10-11 四轮修：删除时**即便宿主仍持有该 live 会话也要发帧**（三轮在此提前返回、
 * 正是本轮回血的直接原因），并把该事实回传为 `clientRowRemoval: 'emitted-live'` ＋
 * `hostStillHoldsSession`。此状态下墓碑**不是冗余、而是必需**：宿主会话列表会无视磁盘
 * 重新列出它（见 purgeTombstone 的四轮说明），行能否不再出现取决于宿主何时 dispose。
 */
export async function deleteArchivedSession(registry, options) {
  const { sessionId, sessionsRoot, trashRoot, projectionCacheRoot, now = Date.now() } = options ?? {}
  if (!isSafeSessionId(sessionId)) throw new Error(`unsafe-session-id: ${JSON.stringify(sessionId)}`)
  if (!archivedIdList(registry).includes(sessionId)) throw new Error('not-archived')
  const trashed = trashSessionDir(sessionsRoot, trashRoot, sessionId, now)
  const projectionCacheMoved = projectionCacheRoot === undefined
    ? []
    : relocateProjectionCache(projectionCacheRoot, sessionId, trashed.target)
  const clientRowRemoval = options?.notifySessionRemoved?.(sessionId) ?? 'unavailable'
  return {
    sessionId,
    deleted: true,
    trashDir: trashed.target,
    originalPath: trashed.source,
    moveMode: trashed.mode,
    archiveTombstoneKept: true,
    unarchivedFromArchiveSet: false,
    workspaceSlotKept: true,
    clientRowRemoval,
    // 四轮自证：帧发过了，但宿主 live 注册表仍持有该会话 ⇒ 下一次 session.list 仍会列出它，
    // 墓碑掩码此刻是唯一还在按住那一行的东西。
    hostStillHoldsSession: clientRowRemoval === 'emitted-live',
    projectionCacheMoved,
    // B-P3·L364：因 8MB 预算未扫描的缓存文件。它们既没搬也没删，可能留下无主残留——
    // 如实回传，让「清理有没有清干净」不再只有实现者知道。
    projectionCacheSkipped: projectionCacheMoved.skipped ?? [],
    // B-P2·L210：指引写失败的显性回执。删成功但指引没写成时，这条会话在回收站里是
    // 「有数据、无索引」的半隐身态，必须让用户看见并拿到手工恢复路径，而不是静默吞掉。
    trashNoteWritten: trashed.noteWritten,
    trashNoteError: trashed.noteError,
    warnings: [
      ...(trashed.noteWritten ? [] : [{
        code: 'trash-note-write-failed',
        message: `回收站恢复指引写失败（${trashed.noteError}）：会话数据已在 ${trashed.target}，但回收站面板不会列出它。手工恢复＝把该目录整体移回 ${trashed.source}。`,
      }]),
      ...((projectionCacheMoved.skipped ?? []).length === 0 ? [] : [{
        code: 'projcache-budget-skipped',
        message: `投影缓存有 ${projectionCacheMoved.skipped.length} 个文件因 8MB 扫描预算未检查，可能残留在 ${projectionCacheRoot}：${projectionCacheMoved.skipped.map((x) => x.name).join('、')}。`,
      }]),
    ],
    restore: trashed.noteWritten
      ? `把 ${trashed.target} 整体移回 ${trashed.source} 即恢复（id 仍在归档集合＝侧栏始终隐藏；移回后本面板会重新列出它，点「恢复」归位）`
      : `⚠️ 回收站面板里找不到这条（指引文件写失败）。手工恢复＝把 ${trashed.target} 整体移回 ${trashed.source}；id 仍在归档集合，故侧栏始终隐藏，移回后在面板点「恢复」归位。`,
  }
}


/**
 * Build the archived rows: one entry per archived id, enriched (best-effort) with
 * header facts from sessionPersistence and a folded title from the session log.
 * A failing per-session read degrades the row, never the whole list.
 * opts.readFallback(id) → { header?, events? }：服务面断供时的文件读取兜底
 * （行内 `source` 字段记录该行数据到底来自哪条链，供面板/工具直接自证，不再静默）。
 *
 * **增量读取**（03O05）：`opts.readCache` ＝{ hit(id), put(id, value) }，由调用方按
 * 「日志文件的 mtime+size 指纹」命中。命中即**跳过 loadEvents 与文件兜底两趟重读**
 * （那是本面板唯一的重活：readFrom ＋ 多帧 zstd 解压），只复用已 fold 好的标题。
 * 头信息（createdAt/cwd/workspace）不缓存——它们来自 persistence.list() 与 workspaces
 * 表，本来就是一次调用，且会随别处操作变化，缓存反而会显旧。
 */
export async function buildArchivedRows(archivedSessionIds, workspaces, headers, loadEvents, opts = {}) {
  const readFallback = opts.readFallback
  const readCache = opts.readCache
  const headerById = new Map((headers ?? []).map((header) => [String(header.id), header]))
  const rows = []
  for (const sessionId of archivedSessionIds ?? []) {
    const id = String(sessionId)
    let header = headerById.get(id)
    let source = header !== undefined ? 'persistence' : 'none'
    let events = []
    let readError
    let title
    let titleFolded = false
    let fallbackHeader
    // 指纹命中 ⇒ 标题直接复用，不再触碰会话日志（本插件最贵的一步）。
    const cached = readCache?.hit(id)
    if (cached !== undefined) {
      title = cached.title
      titleFolded = cached.titleFolded
      if (header === undefined && cached.header !== undefined) {
        // persistence.list() 不可用时，创建时间/cwd 只存在于日志 header 里；不随 title 一起缓存
        // 会让第二拍的行少字段，也会让列表 ETag 每拍都变（实测）。
        header = cached.header
        source = cached.source === 'none' ? 'none' : 'file'
      } else if (header === undefined) source = cached.source === 'none' ? 'none' : 'file'
    } else {
      try {
        events = await loadEvents(id)
      } catch (error) {
        readError = error instanceof Error ? error.message : String(error)
      }
      if ((events === undefined || events.length === 0 || header === undefined) && readFallback !== undefined) {
        try {
          const found = await readFallback(id)
          if (found !== undefined) {
            if (header === undefined && found.header !== undefined) { header = found.header; fallbackHeader = found.header; source = 'file' }
            if (events === undefined || events.length === 0) { events = found.events ?? []; source = found.header !== undefined || (found.events?.length ?? 0) > 0 ? 'file' : source; if (fallbackHeader === undefined && found.header !== undefined) fallbackHeader = found.header }
          }
        } catch (error) {
          readError = `${readError ?? ''}fallback: ${error instanceof Error ? error.message : String(error)}`
        }
      }
      title = foldSessionTitleFromEvents(events) ?? fallbackTitleFromEvents(events)
      titleFolded = title !== undefined
      if (readError === undefined && titleFolded) {
        readCache?.put(id, { title, titleFolded, source, ...(fallbackHeader !== undefined ? { header: fallbackHeader } : {}) })
      }
    }
    const workspace = (workspaces ?? []).find((entry) => (entry.sessionIds ?? []).some((sid) => String(sid) === id))
    rows.push({
      sessionId: id,
      title: title ?? `（无标题 ${id.slice(0, 8)}）`,
      titleFolded,
      source,
      ...(readError !== undefined ? { readError } : {}),
      workspaceTitle: workspace?.title,
      workspacePath: workspace?.path,
      cwd: header?.cwd,
      createdAt: header?.createdAt,
      origin: header?.origin,
    })
  }
  return rows
}

/**
 * 会话根的**一次性索引**：sessionId → 会话目录路径。
 *
 * 动因（03O05 实测的真正热点）：`locateSessionDir` 每调一次就 `readdirSync(sessionsRoot)`
 * 一遍，而「日志有无分档」按 id 逐个调它 ⇒ N 个归档 id 就是 N 次根目录 readdir
 * （再乘 scope 数）。索引一次成型后，分档变成纯内存 Map 查表。
 * 只收**目录**，日志文件名判定留给 probeSessionLog（按需 stat，不为无关会话花钱）。
 */
export function sessionDirIndex(sessionsRoot) {
  const index = new Map()
  let scopes
  try { scopes = fs.readdirSync(sessionsRoot, { withFileTypes: true }) } catch { return index }
  for (const scope of scopes) {
    if (!scope.isDirectory()) continue
    let entries
    try { entries = fs.readdirSync(path.join(sessionsRoot, scope.name), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory() || index.has(entry.name)) continue
      index.set(entry.name, path.join(sessionsRoot, scope.name, entry.name))
    }
  }
  return index
}

/**
 * 探测一个会话目录里的日志文件，并给出**变更指纹**。
 * @returns { file, stamp } — stamp＝`mtimeMs:size`，两者皆无（＝无日志/目录不存在）时为 `'none'`。
 *   指纹判「内容没变」：追加写与编辑器保存都会更新 mtime，而 size+mtime 同时不变
 *   即内容未变；反之 mtime 变而 size 不变（跨帧 zstd 的常见情形）也算变了，不会漏读。
 */
export function probeSessionLog(dir) {
  if (dir === undefined) return { file: undefined, stamp: 'none' }
  for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
    const file = path.join(dir, name)
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      return { file, stamp: `${stat.mtimeMs}:${stat.size}` }
    } catch { /* 换下一种编码 */ }
  }
  return { file: undefined, stamp: 'none' }
}

/**
 * 逐行标题的**增量缓存**：键＝sessionId，值＝{ stamp, title, titleFolded, source }。
 * stamp 不匹配（会话日志变了）或条目已不在归档集合（retain 清掉）⇒ 视同未命中，重读。
 * 纯内存、不落盘：宿主重启后自然重建，代价只是首开一次全量读。
 */
export function makeRowCache() {
  const store = new Map()
  return {
    hit(id, stamp) {
      const entry = store.get(id)
      if (entry === undefined || entry.stamp !== stamp) return undefined
      entry.hits += 1
      return entry.value
    },
    put(id, stamp, value) { store.set(id, { stamp, value, hits: 0 }) },
    /** 只保留本轮仍出现的 id：归档集合长期变动后 Map 不会无界增长。 */
    retain(ids) {
      for (const id of [...store.keys()]) if (!ids.has(id)) store.delete(id)
    },
    stats() {
      let hits = 0
      for (const entry of store.values()) hits += entry.hits
      return { size: store.size, hits }
    },
    clear() { store.clear() },
  }
}

// ---------------------------------------------------------------------------
// Transport fences (identical discipline to dsh-collab-board)
// ---------------------------------------------------------------------------

function isLoopback(req) {
  const addr = req.socket?.remoteAddress ?? ''
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function isTrustedWrite(req) {
  if (!isLoopback(req)) return false
  if (req.headers['x-dsh-archive-manager'] !== '1') return false
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const origin = req.headers.origin
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== req.headers.host) return false
    } catch {
      return false
    }
  }
  return true
}

function writeJson(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(value))
}

/** 列表快照指纹：只覆盖 data（行/墓碑/归档集合），不含每拍变化的 meta 自证计数。 */
export function listEtag(payload) {
  return `"${createHash('sha1').update(JSON.stringify(payload?.data ?? payload)).digest('hex')}"`
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('body-too-large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** 会话根本身是否可读：不可读＝配置错/首次启动，此时不做"日志缺失"筛选，避免把整表误判成已删除。 */
export function sessionsRootReadable(sessionsRoot) {
  try { return fs.statSync(sessionsRoot).isDirectory() } catch { return false }
}

/**
 * 探测会话日志在不在盘（三态，04O03 修 D3）。
 *   · 'present' ＝ 日志文件确认在盘（purge 应拒绝，提示先 restore/delete）
 *   · 'absent'  ＝ 会话根可读、该会话目录或日志确认不在（purge 允许清理）
 *   · 'unknown' ＝ 会话根本身读不了（权限/占用/EPERM），purge 必须 fail-closed
 * 与旧 `locateSessionLogFile` 的区别：旧函数把「读不了」和「不在」混成同一个 undefined，
 * 导致 purge 在根目录故障期间把"日志完好"误判成"已不在盘"而放行清理。
 */
export function probeSessionLogPresence(sessionsRoot, sessionId) {
  if (!sessionsRootReadable(sessionsRoot)) return 'unknown'
  const index = sessionDirIndex(sessionsRoot)
  const dir = index.get(String(sessionId))
  if (dir === undefined) return 'absent'
  return probeSessionLog(dir).file !== undefined ? 'present' : 'absent'
}

/**
 * 归档 id 按「日志是否还在磁盘上」分档（2026-10-05 二轮新增）：
 *   · present ＝ 面板里可恢复的行；
 *   · missing ＝ 日志已不在（回收站式删除留下的墓碑，或日志被手工搬走）——不列成可恢复行，
 *     改由 data.missingLog 披露，绝不静默丢。
 * 会话根读不到时一律归 present（降级＝维持旧行为）。
 *
 * 03O05：可选传 `dirIndex`（sessionDirIndex 的产物）复用已建好的索引，
 * 免得每个 id 各扫一遍 sessions 根；不传则退回逐 id 定位（单测与无索引场景）。
 */
export function partitionArchivedByLogPresence(archivedSessionIds, sessionsRoot, dirIndex) {
  const ids = [...(archivedSessionIds ?? [])].map(String)
  if (!sessionsRootReadable(sessionsRoot)) return { present: ids, missing: [] }
  const index = dirIndex ?? sessionDirIndex(sessionsRoot)
  const present = []
  const missing = []
  for (const id of ids) (probeSessionLog(index.get(id)).file === undefined ? missing : present).push(id)
  return { present, missing }
}

/**
 * 回收站索引：读 `<trashRoot>/<条目>/trash.json`，回答"这条删去哪了、怎么移回来"。
 *
 * 同一 id 可以合法地有多份条目（删除 → 移回 → 再归档删除；或 trashTargetDir 的 `-2/-3` 补号）。
 * B-P2 L318：**不能再取"先读到的那份"**——那既不是最新，也不是补号那份，于是「移回」会把较旧的
 * 快照写回 originalPath（restoreTrashedSession 目标已存在时还会拒绝覆盖），用户拿到旧内容且无提示。
 * 现口径＝按 (deletedAt, 目录名) 取**最新**一份，并把「这个 id 有多份」作为歧义记进 `conflicts`，
 * 让面板/调用方能显式提示，而不是悄悄挑一个。
 *
 * 返回仍是一个 Map（调用方按 `index.get(id)` 用），额外挂了 `conflicts` 数组——
 * 这样既有调用点无需改动，新增的歧义信息又拿得到。坏 JSON/无指引目录一律跳过（展示用途，绝不抛）。
 */
export function readTrashIndex(trashRoot) {
  const bySession = new Map()
  const conflicts = []
  let entries
  try { entries = fs.readdirSync(trashRoot, { withFileTypes: true }) } catch {
    bySession.conflicts = conflicts
    return bySession
  }

  /** 目录名以 `<时间戳>-<sessionId>` 起头；作为 deletedAt 缺失时的次序兜底。 */
  const dirStamp = (name) => {
    const m = /^(\d{10,})/.exec(String(name || ''))
    return m ? Number(m[1]) : 0
  }

  /**
   * 「a 是否比 b 新」：先比 deletedAt（可信 ISO 时间），并列或缺失时比目录名前缀时间戳。
   * 两者都不可判时返回 false ⇒ 保留先读到的那份（保持旧行为，不引入随机翻转）。
   */
  const newerThan = (a, b) => {
    const ta = Date.parse(a?.deletedAt ?? '')
    const tb = Date.parse(b?.deletedAt ?? '')
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta > tb
    if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta)
    const na = dirStamp(a?._dirName)
    const nb = dirStamp(b?._dirName)
    if (na !== nb) return na > nb
    return false
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(trashRoot, entry.name)
    let note
    try {
      note = JSON.parse(fs.readFileSync(path.join(dir, TRASH_NOTE), 'utf8'))
    } catch { continue /* 不是回收站条目（无 trash.json／坏 JSON）：跳过 */ }
    const id = String(note?.sessionId ?? '')
    if (id === '') continue

    const candidate = {
      sessionId: id,
      trashDir: dir,
      originalPath: note?.originalPath,
      deletedAt: note?.deletedAt,
      _dirName: entry.name,
    }

    const prev = bySession.get(id)
    if (!prev) {
      bySession.set(id, candidate)
      continue
    }

    // 第二份起：先登记歧义，再按「最新」决定谁留着
    const bucket = conflicts.find((c) => c.sessionId === id)
    const record = {
      trashDir: candidate.trashDir,
      deletedAt: candidate.deletedAt ?? null,
      dirName: candidate._dirName,
    }
    if (bucket) bucket.candidates.push(record)
    else {
      conflicts.push({
        sessionId: id,
        candidates: [{
          trashDir: prev.trashDir,
          deletedAt: prev.deletedAt ?? null,
          dirName: prev._dirName,
        }, record],
      })
    }

    if (newerThan(candidate, prev)) bySession.set(id, candidate)
  }

  for (const id of bySession.keys()) delete bySession.get(id)._dirName
  bySession.conflicts = conflicts
  return bySession
}

/** Tiny TTL memo so a panel poll storm cannot fan out into per-log reads. */
function memo() {
  const store = new Map()
  return {
    async get(key, ttlMs, produce) {
      const hit = store.get(key)
      if (hit && Date.now() - hit.at < ttlMs) return hit.value
      const value = await produce()
      if (value.ok !== false) store.set(key, { at: Date.now(), value })
      return value
    },
    clear() { store.clear() },
  }
}

// ---------------------------------------------------------------------------
// Services glue
// ---------------------------------------------------------------------------

function requireRegistry(ctx) {
  // inject 已声明 → 活体路径是 ctx.workspaceRegistry；get 仅兜底。
  let registry = ctx.workspaceRegistry
  if (registry === undefined) {
    try {
      registry = ctx.get?.('workspaceRegistry')
    } catch {
      registry = undefined
    }
  }
  if (registry === undefined) throw new Error('workspace registry is not composed (dsh-workspace missing)')
  return registry
}

function requirePersistence(ctx) {
  let persistence = ctx.sessionPersistence
  if (persistence === undefined) {
    try {
      persistence = ctx.get?.('sessionPersistence')
    } catch {
      persistence = undefined
    }
  }
  return persistence
}

/**
 * 把任意运行时值收敛为 tools 层 lossless-JSON 校验接受的纯数据：
 * undefined/函数/符号＝对象上删键、数组里转 null；NaN/±Infinity＝null；
 * bigint＝十进制字符串；其余原样（对象/数组递归、浅拷贝不原地改）。
 */
export function toLosslessJson(value) {
  const replacer = function (_key, inner) {
    if (typeof inner === 'bigint') return String(inner)
    if (typeof inner === 'number' && !Number.isFinite(inner)) return null
    if (typeof inner === 'function' || typeof inner === 'symbol') return undefined
    if (inner instanceof Error) return { error: inner.message }
    return inner
  }
  try {
    return JSON.parse(JSON.stringify(value, replacer))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 借-09 交接新鲜度闸（2026-10-24 立；2026-10-28 降级为**只提醒不拦截**）
//
// 病根＝归档删除是「换会话前最后一个动作」，而换会话意味着当前上下文**即将消失**；
// 若 §〇「当前交接」还是几小时前的旧文，新会话读板接到的就是过期现场（读错段、漏在途项、
// 重做已做完的活）。
//
// 2026-10-28 H 裁定「这个不应该拦截」，三条理由都成立：
//   ① 本插件的删除是**回收站式、可逆的**（整目录进 ~/.dsh/trash/sessions/，移回即复活），
//      19O12 立闸时写的「删除是唯一不可逆形状的动作」这个前提不成立；
//   ② 拿共享板 §〇 的新鲜度去硬拦本地清理，等于把别端的板务变成自己的删除死锁
//      （实测 §〇 94.2h 未动，而板面其它段天天在改）；
//   ③ 面板根本没有 force 入口，报错让人「显式 force:true」＝死胡同。
// 故闸降级为**警告**：删除照做，成功结果里带 data.handoffWarning，面板负责显示；
// force:true 仍保留＝已知晓、静默本次提醒并留痕（工具面兼容）。
//
// ⚠ 为什么**不用 mtime 判新鲜**：
//   原子写回（tmp + rename）⇒ inode 每次都换，mtime 恒等于「最后一次
//   任何写回」的时刻。于是「文件被重排了十次但 §〇 一字未动」会被判成**新鲜**——
//   假闸隐患。
//   故新鲜度＝**§〇 块内容指纹**（sha256）是否变化；first_seen_at 记「这块内容最早何时
//   见到」，指纹一变即重置。改用指纹后，mtime 漂移造不出假绿。
//
// 判定侧仍 **fail-closed**（读不到/无块/无文件 ⇒ 判不新鲜 ⇒ 出警告），绝不 fail-open：
// 「读不到交接」不等于「交接是新的」。但判定结果只影响要不要提醒，不再阻断删除。
// ---------------------------------------------------------------------------

/** §〇 块标题前缀。 */
export const HANDOFF_SECTION = '## 〇、'
/** 默认新鲜度阈值（小时）。 */
export const HANDOFF_MAX_STALE_HOURS = 2

/** 指纹状态文件默认落点（与归档/回收站同 DSH_HOME 推导链）。 */
export function defaultHandoffStateFile(env = process.env) {
  const home = env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'handoff-freshness.json')
}

/** 交接文件默认路径（默认关闭；可通过 DSH_HANDOFF_BOARD_FILE 或 config.handoffBoardFile 开启）。 */
export function defaultHandoffBoardFile(env = process.env) {
  return env.DSH_HANDOFF_BOARD_FILE || null
}

/**
 * force **静默本次提醒**同样必须留痕（借-09）：否则「每次都 force」会让交接过期
 * 长期无人看见。追加写 jsonl；写失败不阻断删除（留痕失败≠动作非法，但绝不静默吞掉——
 * 返回 false 供调用方记日志）。
 */
export function appendHandoffForceLedger(active, sessionId, gate) {
  const file = active.handoffForceLedger ?? defaultHandoffForceLedger()
  const row = JSON.stringify({
    at: new Date().toISOString(),
    sessionId,
    fingerprint: gate.fingerprint ?? null,
    stale_hours: gate.stale_hours === null ? null : Number(gate.stale_hours.toFixed(3)),
    action: 'archived_session_delete.force',
  })
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${row}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** force 留痕默认落点（与回收站同 DSH_HOME 推导链）。 */
export function defaultHandoffForceLedger(env = process.env) {
  const home = env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'handoff-force.jsonl')
}

/**
 * 从板面文本里切出 §〇 块正文行（标题行之后 → 下一个 `## ` 之前）。
 * 区间口径与取数层 `_section_bounds` 同形；返回 null 表示**该板面根本没有 §〇 块**。
 */
export function extractHandoffBlock(lines) {
  const start = lines.findIndex((l) => l.startsWith(HANDOFF_SECTION))
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) { end = i; break }
  }
  return lines.slice(start, end)
}

/** §〇 块内容指纹：逐行 strip 后 join，sha256。空/无块 ⇒ null（不是空串指纹，防误当新鲜）。 */
export function handoffFingerprint(lines) {
  const block = extractHandoffBlock(lines)
  if (block === null) return null
  // 只留非空行：空行增减属排版抖动，不该算「交接变了」。
  const body = block.map((l) => l.trim()).filter((l) => l !== '').join('\n')
  if (body === '') return null
  return createHash('sha256').update(body, 'utf8').digest('hex')
}

/** 读状态文件；缺失/损坏 ⇒ 空对象（首次观察，不抛——损坏不该让删除动作炸掉）。 */
export function readHandoffState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** 写状态文件（原子写：tmp+rename，与板面写回同口径）；父目录自动建。 */
export function writeHandoffState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/**
 * 观察一次当前 §〇 指纹，返回新鲜度判定（纯逻辑，fs 经注入 ⇒ 单测可全覆盖）。
 *
 * 判定链（严格顺序，任何一步 fail-closed）：
 *   ① 板面读不到/无 §〇 块 ⇒ stale=true，reason=no-handoff（拒，含 §〇 文案）
 *   ② 指纹是新见的 ⇒ 记 first_seen_at=now，判 **fresh**（第一次见到当然算新鲜）
 *   ③ 指纹见过 ⇒ stale_hours=(now-first_seen_at)/3600；>阈值 ⇒ stale=true
 *
 * 返回 { fresh, stale_hours, fingerprint, reason }；reason 为 null 表示新鲜。
 */
export function evaluateHandoffFreshness({
  boardLines, now = Date.now(), state = {}, maxStaleHours = HANDOFF_MAX_STALE_HOURS,
} = {}) {
  const fingerprint = handoffFingerprint(boardLines ?? [])
  if (fingerprint === null) {
    return { fresh: false, stale_hours: null, fingerprint: null, reason: 'no-handoff' }
  }
  const seen = state[fingerprint]
  const firstSeen = typeof seen === 'number' && Number.isFinite(seen) ? seen : null
  if (firstSeen === null) {
    return { fresh: true, stale_hours: 0, fingerprint, reason: 'first-seen' }
  }
  const staleHours = Math.max(0, (now - firstSeen) / 3_600_000)
  if (staleHours > maxStaleHours) {
    return { fresh: false, stale_hours: staleHours, fingerprint, reason: 'stale' }
  }
  return { fresh: true, stale_hours: staleHours, fingerprint, reason: null }
}

/**
 * 闸的完整裁定（读板面 → 判新鲜 → 必要时刷新 first_seen_at → 写回状态）。
 * 返回 { ok, error, fresh, stale_hours, fingerprint }；ok=false ＝ **交接过期**，
 * 调用方据此出提醒（2026-10-28 起不再据此拒删）。
 *
 * 状态只在**判新鲜**时推进（指纹新见 ⇒ 记 now）；过期时不推进，否则「查一次再查一次」
 * 会因 first_seen_at 被刷新而假绿——那正是把提醒做成橡皮图章的经典手法。
 */
export function checkHandoffFreshness({
  boardFile, stateFile, now = Date.now(), maxStaleHours = HANDOFF_MAX_STALE_HOURS, force = false,
} = {}) {
  const max = typeof maxStaleHours === 'number' && Number.isFinite(maxStaleHours)
    ? maxStaleHours : HANDOFF_MAX_STALE_HOURS
  let lines
  try {
    lines = fs.readFileSync(boardFile, 'utf8').replace(/\r\n/g, '\n').split('\n')
  } catch {
    return {
      ok: false, fresh: false, stale_hours: null, fingerprint: null,
      error: `交接提醒：读不到板面 §〇（${boardFile}）——建议补 §〇 当前交接块`
        + '（`cache --kind handoff`，进度/下一步/卡点三字段齐全）；本次删除不受影响。',
    }
  }
  const state = readHandoffState(stateFile)
  const verdict = evaluateHandoffFreshness({ boardLines: lines, now, state, maxStaleHours: max })
  if (verdict.fresh) {
    if (verdict.reason === 'first-seen') {
      state[verdict.fingerprint] = now
      writeHandoffState(stateFile, state)
    }
    return { ok: true, fresh: true, stale_hours: verdict.stale_hours, fingerprint: verdict.fingerprint, error: null }
  }
  if (force === true) {
    // force 也要刷新指纹时刻：静默一次后，下一次不应立刻又因同一旧内容被提醒（否则 force 形同虚设）。
    state[verdict.fingerprint] = now
    writeHandoffState(stateFile, state)
    return { ok: true, fresh: false, stale_hours: verdict.stale_hours, fingerprint: verdict.fingerprint, error: null, forced: true }
  }
  const hours = verdict.stale_hours === null ? '?' : verdict.stale_hours.toFixed(1)
  const why = verdict.reason === 'no-handoff'
    ? '板面里没有 §〇「当前交接」块'
    : `§〇「当前交接」块已 ${hours}h 未更新（阈值 ${max}h）`
  return {
    ok: false, fresh: false, stale_hours: verdict.stale_hours, fingerprint: verdict.fingerprint,
    error: `交接提醒：${why}——建议补 §〇 当前交接块`
      + '（`cache --kind handoff`，进度/下一步/卡点三字段齐全）；本次删除不受影响。',
  }
}

/**
 * Read one session's persisted events for title folding. Prefers the detached
 * suffix read (readFrom) so no preparation/resume machinery is touched; falls
 * back to load() when a backend lacks readFrom.
 */
/**
 * Read one session's persisted events for title folding. Prefers the detached
 * suffix read (readFrom) so no preparation/resume machinery is touched; falls
 * back to load() when a backend lacks readFrom. 活体实测（09-30）本机后端两者皆无
 * ⇒ 方法缺失时直接返回空让 buildArchivedRows 走文件兜底，**绝不误调**（否则每行
 * 挂一条 "is not a function" 的 readError 噪音）。
 */
async function loadSessionEvents(persistence, sessionId) {
  if (typeof persistence?.readFrom === 'function') {
    const found = await persistence.readFrom(sessionId, 0)
    return found?.events ?? []
  }
  if (typeof persistence?.load === 'function') {
    const inspection = await persistence.load(sessionId)
    return inspection?.events ?? []
  }
  return []
}

async function produceList(ctx, active = settings(undefined), rowCache = undefined) {
  const registry = requireRegistry(ctx)
  const persistence = requirePersistence(ctx)
  const meta = {
    persistencePresent: persistence !== undefined,
    persistenceHasList: typeof persistence?.list === 'function',
    persistenceHasReadFrom: typeof persistence?.readFrom === 'function',
    listCount: 0,
    fallbackUsed: false,
  }
  let headers = []
  if (typeof persistence?.list === 'function') {
    try {
      headers = await persistence.list()
      meta.listCount = headers.length
    } catch (error) {
      meta.listError = error instanceof Error ? error.message : String(error)
    }
  }
  const sessionsRoot = active.sessionsRoot ?? defaultSessionsRoot()
  const archivedIds = archivedIdList(registry)
  // 索引与指纹各只建一次：分档、逐行取指纹、文件兜底读全部复用它（03O05 的省时主因）。
  const dirIndex = sessionDirIndex(sessionsRoot)
  const { present, missing } = partitionArchivedByLogPresence(archivedIds, sessionsRoot, dirIndex)
  const stamps = new Map(present.map((id) => [id, probeSessionLog(dirIndex.get(id)).stamp]))
  if (rowCache !== undefined) rowCache.retain(new Set(present))
  const cache = rowCache === undefined ? undefined : {
    hit: (id) => rowCache.hit(id, stamps.get(id)),
    put: (id, value) => rowCache.put(id, stamps.get(id), value),
  }
  const trashIndex = readTrashIndex(active.trashRoot ?? defaultTrashRoot())
  meta.archivedCount = archivedIds.length
  meta.missingLogCount = missing.length
  const before = rowCache?.stats().hits ?? 0
  const rows = await buildArchivedRows(
    present,
    registry.list(),
    headers,
    (id) => loadSessionEvents(persistence, id),
    {
      readCache: cache,
      readFallback: (id) => {
        const file = probeSessionLog(dirIndex.get(id)).file
        if (file === undefined) return undefined
        const found = parseSessionLogText(decodeZstdFrames(fs.readFileSync(file)))
        if (found !== undefined && (found.header !== undefined || found.events.length > 0)) meta.fallbackUsed = true
        return found
      },
    },
  )
  // 增量读取的自证计数：复用多少行 / 本轮真读多少行（面板与工具都直接显示它，不静默）。
  const after = rowCache?.stats().hits ?? 0
  meta.rowsReused = after - before
  meta.rowsRead = Math.max(0, rows.length - meta.rowsReused)
  /* 墓碑（日志已移走）不进可恢复行，但必须披露：能定位到回收站条目的补上原路径＝"怎么移回来" */
  const missingLog = missing.map((id) => {
    const note = trashIndex.get(id)
    return note === undefined ? { sessionId: id } : { ...note }
  })
  const payload = toLosslessJson({
    ok: true,
    data: { rows, archivedSessionIds: archivedIds, missingLog },
    meta,
  })
  return { ...payload, etag: listEtag(payload) }
}

/** 删除失败的对外可读化：常见的「磁盘上没这个会话」「会话正被占用」给出人话原因。 */
function describeDeleteError(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('session-log-not-found')) return '会话日志目录不存在（可能已删除或从未落盘）'
  if (/EBUSY|EPERM|EACCES|resource busy|being used by another process/i.test(message)) {
    return `会话目录被占用（该会话可能正在打开/写入中，请先关闭它再删）：${message}`
  }
  return message
}

/** 当前归档集合（真 registry 是 getter；取数兜底到 requireState，便于纯函数单测与未来形态变化）。 */
function archivedIdList(registry) {
  const direct = registry?.archivedSessionIds
  if (Array.isArray(direct)) return direct.map((id) => String(id))
  try {
    return [...(registry.requireState().archivedSessionIds ?? [])].map((id) => String(id))
  } catch {
    return []
  }
}

/**
 * 恢复的**唯一实现**（面板路由与模型工具同源，杜绝两套逻辑漂移）。
 * 二轮新增闸：若该 id 仍在归档集合、而磁盘上找不到它的会话日志（＝回收站式删除留下的
 * 墓碑，或日志被手工搬走），**拒绝**恢复——放它回侧栏只会造出"点开是空/打不开"的幽灵行
 * （正是 2026-10-05 报障的形态）。提示＝先把回收站目录移回原路径，面板会重新列出它。
 * 不在归档集合的 id 仍按 README 语义走幂等 no-op（不写盘）。
 */
export async function performRestore(ctx, active, sessionId) {
  const registry = requireRegistry(ctx)
  if (!isSafeSessionId(sessionId)) return { ok: false, error: `sessionId 形状非法：${JSON.stringify(sessionId)}` }
  const sessionsRoot = active?.sessionsRoot ?? defaultSessionsRoot()
  if (archivedIdList(registry).includes(sessionId) && locateSessionLogFile(sessionsRoot, sessionId) === undefined) {
    return {
      ok: false,
      error: 'session-log-missing（该会话的日志不在磁盘上：多半已被移入回收站。'
        + '把回收站（~/.dsh/trash/sessions/）里对应目录整体移回它的原路径，本面板会重新列出它，再点「恢复」）',
    }
  }
  try {
    return { ok: true, data: toLosslessJson(await restoreArchivedSession(registry, sessionId)) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 删除的**唯一实现**（面板路由与模型工具同源，杜绝两套逻辑漂移）。
 * 守卫顺序＝id 形状 → 保护名单 → 必须已归档 → 移目录（id 留作墓碑，见 deleteArchivedSession）。
 */
export async function performDelete(ctx, active, sessionId, options = {}) {
  const registry = requireRegistry(ctx)
  if (!isSafeSessionId(sessionId)) return { ok: false, error: `sessionId 形状非法：${JSON.stringify(sessionId)}` }
  if ((active.protectSessionIds ?? []).some((id) => String(id) === sessionId)) {
    return { ok: false, error: 'session-protected（该 id 在 protectSessionIds 保护名单里）' }
  }
  if (!archivedIdList(registry).includes(sessionId)) {
    return { ok: false, error: 'not-archived（本插件只删除**已归档**会话；非归档会话请先在侧栏右键「归档会话」）' }
  }
  // 借-09 交接新鲜度闸：**只在确认这条真的删得动之后**才判。
  // 顺序有意为之——把闸放在最前面会让「id 压根不存在」这类误操作也报「交接不新鲜」，
  // 掩盖真病因（借-07 教训：判据对了但报因错位，一样是误诊）。
  // 2026-10-28 起闸只出提醒不拒删：过期时把 handoffWarning 附进成功结果（见本节头注释）。
  let handoffWarning = null
  const boardFile = active.handoffBoardFile ?? defaultHandoffBoardFile()
  if (active.handoffFreshnessGate !== false && boardFile) {
    const gate = checkHandoffFreshness({
      boardFile,
      stateFile: active.handoffStateFile ?? defaultHandoffStateFile(),
      maxStaleHours: active.handoffMaxStaleHours ?? HANDOFF_MAX_STALE_HOURS,
      force: options.force === true,
    })
    if (gate.ok !== true) {
      handoffWarning = {
        stale_hours: gate.stale_hours,
        fingerprint: gate.fingerprint,
        message: gate.error,
      }
    } else if (gate.forced === true) {
      appendHandoffForceLedger(active, sessionId, gate)
    }
  }
  try {
    const data = await deleteArchivedSession(registry, {
      sessionId,
      sessionsRoot: active.sessionsRoot,
      trashRoot: active.trashRoot,
      projectionCacheRoot: active.projectionCacheRoot,
      notifySessionRemoved: sessionRemovedNotifier(ctx),
    })
    return {
      ok: true,
      data: toLosslessJson(handoffWarning === null ? data : { ...data, handoffWarning }),
    }
  } catch (error) {
    return { ok: false, error: describeDeleteError(error) }
  }
}

/**
 * **从回收站恢复**的唯一实现（面板路由与模型工具同源）。
 *
 * 与 performRestore（取消归档）是**两步、不合并**：
 *   本步＝把回收站目录移回原路径（只动文件系统）；归位＝用户再点「恢复」取消归档。
 * 合并会重演 2026-10-11 的回血事故（解掩早于客户端放手）；这里是移回成功即可见，
 * 解掩仍走既有的 restoreArchivedSession 那条写链，一动一静各守各的。
 *
 * 守卫顺序＝id 形状 → 保护名单 → 回收站是否有该条指引 → 原路径不得已存在（绝不覆盖）。
 */
export async function performRestoreTrashed(ctx, active, sessionId) {
  if (!isSafeSessionId(sessionId)) return { ok: false, error: `sessionId 形状非法：${JSON.stringify(sessionId)}` }
  if ((active.protectSessionIds ?? []).some((id) => String(id) === sessionId)) {
    return { ok: false, error: 'session-protected（该 id 在 protectSessionIds 保护名单里）' }
  }
  try {
    const data = restoreTrashedSession(active.trashRoot ?? defaultTrashRoot(), { sessionId })
    return { ok: true, data: toLosslessJson(data) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('restore-target-occupied')) {
      return { ok: false, error: '原路径已经有一个同名会话目录，拒绝覆盖（它可能正是活着的那个）。'
        + '回收站副本原样保留，请人工核对后再处理。' }
    }
    if (message.includes('trash-entry-not-found')) {
      return { ok: false, error: '回收站里找不到这条的指引（trash.json 缺失或目录被手工挪走）；'
        + '请按本面板给出的原路径手工移回。' }
    }
    if (message.includes('trash-dir-gone')) {
      return { ok: false, error: '回收站目录已不在（可能已被手工移回或删除）；刷新列表确认它是否已回来。' }
    }
    return { ok: false, error: message }
  }
}

/**
 * 清理墓碑的**唯一实现**（面板路由与模型工具同源）。守卫顺序与 performDelete 同构，
 * 额外加一条「磁盘上不得还有日志」。逐条处理：一条失败不阻断其余（返回 failed 明细）。
 */
export async function performPurge(ctx, active, sessionIds) {
  const registry = requireRegistry(ctx)
  const list = [...(sessionIds ?? [])].map(String).filter((id) => id !== '')
  if (list.length === 0) return { ok: false, error: 'sessionIds-required' }
  const notifySessionRemoved = sessionRemovedNotifier(ctx)
  const purged = []
  const failed = []
  for (const sessionId of list) {
    if (!isSafeSessionId(sessionId)) {
      failed.push({ sessionId, error: `sessionId 形状非法：${JSON.stringify(sessionId)}` })
      continue
    }
    if ((active.protectSessionIds ?? []).some((id) => String(id) === sessionId)) {
      failed.push({ sessionId, error: 'session-protected（该 id 在 protectSessionIds 保护名单里）' })
      continue
    }
    try {
      const result = await purgeTombstone(registry, sessionId, {
        sessionsRoot: active.sessionsRoot,
        notifySessionRemoved,
        // 四轮：宿主仍持有该会话时拒绝解掩（清理＝回血），见 purgeTombstone 的 session-live 闸。
        isSessionLive: (id) => isSessionLive(ctx, id),
      })
      if (result.purged === true) purged.push(result)
      else failed.push({ sessionId, error: result.reason, archiveIdKeptAsTombstone: result.archiveIdKeptAsTombstone === true })
    } catch (error) {
      failed.push({ sessionId, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (purged.length === 0 && failed.length > 0) return { ok: false, error: failed[0].error, data: toLosslessJson({ purged, failed }) }
  return { ok: true, data: toLosslessJson({ purged, failed }) }
}

// ---------------------------------------------------------------------------
// Agent tools
// ---------------------------------------------------------------------------

/** defineTool replacement: parameters → JSON Schema; register requires output { schema, render }. */
function tool(definition) {
  return {
    ...definition,
    parameters: (() => {
      const properties = {}
      const required = []
      for (const [name, spec] of Object.entries(definition.parameters ?? {})) {
        const { required: req, ...rest } = spec
        properties[name] = rest
        if (req) required.push(name)
      }
      const schema = { type: 'object', properties }
      if (required.length > 0) schema.required = required
      return schema
    })(),
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
  }
}

function buildTools(ctx, invalidate, getSettings, rowCache) {
  return [
    tool({
      name: 'archived_session_list',
      description: [
        'List the DSH sessions that were archived (side-bar hidden via workspace.archiveSession) and are still recoverable.',
        'Rows carry sessionId, folded title, owning workspace, cwd and creation time. Sessions whose session log is gone (trashed/deleted) are NOT rows — they come back under data.missingLog with their trash dir and original path, because unmasking one would put a phantom row back into the side bar.',
        'DSH has no official list/restore entry — this tool plus the 「归档对话」 side panel is the recovery surface.',
        'Incremental (03O05): only sessions whose log changed since the last listing are re-read; meta.rowsReused / meta.rowsRead report how many rows came from cache vs were re-read.',
        'Triggers: 归档对话, 归档会话, 已归档, archived sessions.',
      ].join(' '),
      parameters: {},
      async execute() {
        try {
          return await produceList(ctx, getSettings(), rowCache)
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
    }),    tool({
      name: 'archived_session_restore',
      description: [
        'Restore (unarchive) one DSH session: removes its id from the archive set through WorkspaceRegistry\'s own operation queue — the same write chain archiveSession uses, so the sidebar updates live via host/archived-sessions-changed.',
        'Restoring keeps workspace accounting and the session log untouched (official README semantics: unarchive only removes the id; an id that is not archived resolves as a no-op). Refused when the id is archived but its session log is missing on disk (a trashed/deleted session): unmasking that id would render a phantom row in the side bar — move the trash directory back to its original path first.',
        'This tool only unarchives — it never deletes; deletion is the separate, trash-based archived_session_delete.',
        'Triggers: 恢复对话, 恢复会话, 取消归档, unarchive.',
      ].join(' '),
      parameters: {
        sessionId: { type: 'string', required: true, description: 'Exact archived session id (from archived_session_list).' },
      },
      async execute(args) {
        const sessionId = String(args?.sessionId ?? '')
        if (sessionId === '') return { ok: false, error: 'sessionId-required' }
        const result = await performRestore(ctx, getSettings(), sessionId)
        if (result.ok) invalidate()
        return result
      },
    }),    tool({
      name: 'archived_session_delete',
      description: [
        'Delete one ARCHIVED DSH session with TRASH semantics: its whole session directory is MOVED to <DSH_HOME>/trash/sessions/<timestamp>-<sessionId>/ (plus a trash.json restore note).',
        'The id STAYS in the registry archive set as a tombstone, and the plugin emits the official forwarded event api-session/removed so every connected client drops that side-bar row at once (the client session list only self-corrects on a full session.list refresh, which a cold session never triggers — 2026-10-11 fix for the \"deleted conversation comes back to the workspace\" defect).',
        'Nothing is permanently erased: moving the directory back to its original path makes the session appear in the panel again, where 「恢复」 unarchives it into its original position (the workspace accounting slot is deliberately kept). Refused when the id is not archived, or when its session log is already missing.',
        'Requires confirm:true (destructive-shaped action). Call archived_session_list first to get the exact sessionId.',
        '借-09 交接新鲜度提醒：§〇「当前交接」块超过 handoffMaxStaleHours（默认 2h）未更新时，删除**照常执行**，但成功结果 data.handoffWarning 会带出提醒（面板也会显示）；handoffFreshnessGate:false 可整体关掉该提醒，force:true 可静默本次并留痕进 handoff-force.jsonl。',
        'Triggers: 删除对话, 删除归档对话, 回收站删除, delete archived session, trash session.',
      ].join(' '),
      parameters: {
        sessionId: { type: 'string', required: true, description: 'Exact archived session id (from archived_session_list).' },
        confirm: { type: 'boolean', required: true, description: 'Must be true; any other value refuses the call.' },
        force: { type: 'boolean', required: false, description: '借-09：已知晓交接过期、静默本次提醒并留痕（严格 true；不会改变删除本身的成败）。' },
      },
      async execute(args) {
        const sessionId = String(args?.sessionId ?? '')
        if (args?.confirm !== true) return { ok: false, error: 'confirm-required（本动作会把会话移入回收站，须显式 confirm:true）' }
        if (sessionId === '') return { ok: false, error: 'sessionId-required' }
        const result = await performDelete(ctx, getSettings(), sessionId, { force: args?.force })
        if (result.ok) invalidate()
        return result
      },
    }),
    tool({
      name: 'archived_session_restore_trashed',
      description: [
        'Restore a session that was ALREADY DELETED (trash-based) with archived_session_delete: moves its whole directory back from <DSH_HOME>/trash/sessions/<stamp>-<id>/ to the originalPath recorded in that directory\'s trash.json.',
        'Disk-only operation — the archive id STAYS in the archive set, so the side bar keeps hiding it; after this call the session reappears as a recoverable row in archived_session_list, and 「恢复」(archived_session_restore) then unarchives it. The two steps are deliberately separate: merging them would unmask the row before the client has let go, which is exactly the 2026-10-11 "deleted conversation comes back to the workspace" defect.',
        'Refuses to overwrite: if originalPath already exists (a live session may be sitting there) the call fails and the trash copy is left untouched — never destroys a possibly-live session directory.',
        'Refused when the trash entry/note is missing (moved by hand) or the trash directory is gone. Not destructive: on failure nothing on disk changes.',
        'Requires confirm:true. Call archived_session_list first: the targets are its data.missingLog ids — this is the programmatic form of the 「移回原位」 button in the 归档对话 panel.',
        'Triggers: 恢复已删除, 从回收站恢复, 已删除会话恢复, 移回原位, restore trashed session, restore deleted conversation.',
      ].join(' '),
      parameters: {
        sessionId: {
          type: 'string',
          required: true,
          description: 'Exact session id to bring back (from archived_session_list data.missingLog).',
        },
        confirm: { type: 'boolean', required: true, description: 'Must be true; any other value refuses the call.' },
      },
      async execute(args) {
        const sessionId = String(args?.sessionId ?? '')
        if (args?.confirm !== true) return { ok: false, error: 'confirm-required（本动作会把回收站目录移回原位，须显式 confirm:true）' }
        if (sessionId === '') return { ok: false, error: 'sessionId-required' }
        const result = await performRestoreTrashed(ctx, getSettings(), sessionId)
        if (result.ok) invalidate()
        return result
      },
    }),
    tool({
      name: 'archived_session_purge',
      description: [
        'Clear the REGISTRY RECORDS of sessions that were already deleted (trash-based) with archived_session_delete: removes each id from the archive set through WorkspaceRegistry\'s own operation queue and drops its workspace accounting slot via WorkspaceEntity.detachSession — both official write chains.',
        'This only erases bookkeeping (it also silences the host\'s per-startup "session header is missing" warning for those ids). NOTHING on disk is touched: the trash copy under <DSH_HOME>/trash/sessions/ stays, so moving that directory back to its originalPath still revives the session in place.',
        'Each id is announced with the official forwarded event api-session/removed before its archive id is dropped, so the stale side-bar row goes away with the bookkeeping instead of reappearing in the workspace (2026-10-11 fix).',
        'Refused when the Host still holds that session live (2026-10-11 second fix): while the Host keeps the session in its live registry, every session.list re-lists it regardless of the disk state, so clearing the record would only unmask a row that immediately comes back — close the conversation (or restart DSH) first.',
        'Refused when an id is not archived, is in protectSessionIds, or still has its session log on disk (that one is a recoverable row — restore or delete it first).',
        'Requires confirm:true. Call archived_session_list first: the targets are its data.missingLog ids.',
        'Triggers: 清理已删除, 清理归档记录, 清墓碑, 清除已删除会话记录, purge archived tombstones.',
      ].join(' '),
      parameters: {
        sessionIds: {
          type: 'array',
          required: true,
          description: 'Exact session ids to clean up (from archived_session_list data.missingLog).',
          items: { type: 'string' },
        },
        confirm: { type: 'boolean', required: true, description: 'Must be true; any other value refuses the call.' },
      },
      async execute(args) {
        if (args?.confirm !== true) return { ok: false, error: 'confirm-required（本动作会抹掉归档登记与工作区记账位，须显式 confirm:true）' }
        const ids = Array.isArray(args?.sessionIds) ? args.sessionIds : []
        const result = await performPurge(ctx, getSettings(), ids)
        if (result.ok) invalidate()
        return result
      },
    }),
  ]
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

export function apply(ctx, config) {
  let s = settings(config)
  const cached = memo()
  // 逐行标题的增量缓存（03O05）：跨「打开面板」的多次请求存活，故必须是 apply 级实例。
  // 写操作（restore/delete/purge）后由 invalidate() 一并清空——归档集合变了，
  // 那批 id 的指纹判定已无意义，整批丢弃最省事也最安全。
  const rowCache = makeRowCache()
  const invalidate = () => { cached.clear(); rowCache.clear() }

  ctx.effect(() => {
    const disposers = []
    const routes = [
      {
        kind: 'exact',
        path: `${ARCHIVE_MANAGER_API_PREFIX}/list`,
        handler: (req, res) => {
          if (req.method !== 'GET') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          if (!isLoopback(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' })
          if (!s.enabled) return writeJson(res, 503, { ok: false, error: 'plugin-disabled' })
          cached.get('list', s.listCacheMs, () => produceList(ctx, s, rowCache))
            .then((value) => {
              const headers = value?.etag === undefined ? undefined : { etag: value.etag }
              const asked = String(req.headers['if-none-match'] ?? '').split(',').map((tag) => tag.trim())
              if (value?.etag !== undefined && asked.includes(value.etag)) {
                // 数据没变：不重传行，客户端继续用本地快照（meta 自证计数也不刷新）。
                res.writeHead(304, { 'cache-control': 'no-store', ...headers })
                res.end()
                return
              }
              writeJson(res, 200, value, headers)
            })
            .catch((error) => writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) }))
        },
      },
      {
        kind: 'exact',
        path: `${ARCHIVE_MANAGER_API_PREFIX}/restore`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          if (!isTrustedWrite(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' })
          if (!s.enabled) return writeJson(res, 503, { ok: false, error: 'plugin-disabled' })
          let body
          try {
            body = await readBody(req)
          } catch (error) {
            return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          const sessionId = String(body?.sessionId ?? '')
          if (sessionId === '') return writeJson(res, 400, { ok: false, error: 'sessionId-required' })
          const result = await performRestore(ctx, s, sessionId)
          if (result.ok) invalidate()
          writeJson(res, result.ok ? 200 : 400, result)
        },
      },
      {
        kind: 'exact',
        path: `${ARCHIVE_MANAGER_API_PREFIX}/restore-trashed`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          if (!isTrustedWrite(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' })
          if (!s.enabled) return writeJson(res, 503, { ok: false, error: 'plugin-disabled' })
          let body
          try {
            body = await readBody(req)
          } catch (error) {
            return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          const sessionId = String(body?.sessionId ?? '')
          if (sessionId === '') return writeJson(res, 400, { ok: false, error: 'sessionId-required' })
          const result = await performRestoreTrashed(ctx, s, sessionId)
          if (result.ok) invalidate()
          writeJson(res, result.ok ? 200 : 400, result)
        },
      },
      {
        kind: 'exact',
        path: `${ARCHIVE_MANAGER_API_PREFIX}/delete`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          if (!isTrustedWrite(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' })
          if (!s.enabled) return writeJson(res, 503, { ok: false, error: 'plugin-disabled' })
          let body
          try {
            body = await readBody(req)
          } catch (error) {
            return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          if (body?.confirm !== true) return writeJson(res, 400, { ok: false, error: 'confirm-required' })
          const sessionId = String(body?.sessionId ?? '')
          const result = await performDelete(ctx, s, sessionId, { force: body?.force })
          if (result.ok) invalidate()
          writeJson(res, result.ok ? 200 : 400, result)
        },
      },
    {
        kind: 'exact',
        path: `${ARCHIVE_MANAGER_API_PREFIX}/purge`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          if (!isTrustedWrite(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' })
          if (!s.enabled) return writeJson(res, 503, { ok: false, error: 'plugin-disabled' })
          let body
          try {
            body = await readBody(req)
          } catch (error) {
            return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          if (body?.confirm !== true) return writeJson(res, 400, { ok: false, error: 'confirm-required' })
          const ids = Array.isArray(body?.sessionIds) ? body.sessionIds : []
          const result = await performPurge(ctx, s, ids)
          if (result.ok) invalidate()
          writeJson(res, result.ok ? 200 : 400, result)
        },
      },
    ]
    for (const route of routes) disposers.push(ctx.webServer.register(route))
    return () => { for (const dispose of disposers.splice(0)) dispose() }
  }, 'archive-manager: routes')

  ctx.effect(() => {
    let registry
    try {
      registry = ctx.get('tools')
    } catch {
      registry = undefined
    }
    if (registry === undefined || typeof registry.register !== 'function' || !s.enabled) return
    const disposers = buildTools(ctx, invalidate, () => s, rowCache).map((definition) => registry.register(definition))
    return () => { for (const dispose of disposers.splice(0)) dispose() }
  }, 'archive-manager: agent tools')

  ctx.on?.('loader/volatile-update', () => {
    s = settings(config)
    invalidate()
  })

  // 启动自愈（2026-10-11 三轮修）：给「修复前就已解掩」的幽灵行补发行消失帧。
  // 只发帧、不动任何数据；对客户端是幂等空操作，故每次启动重算也无副作用。
  ctx.effect(() => {
    try {
      const registry = requireRegistry(ctx)
      const ghosts = planGhostRowHeal(s.trashRoot ?? defaultTrashRoot(), s.sessionsRoot ?? defaultSessionsRoot(), archivedIdList(registry))
      if (ghosts.length === 0) return
      const notify = sessionRemovedNotifier(ctx)
      for (const sessionId of ghosts) notify(sessionId)
      ctx.logger?.info?.(`archive-manager: re-announced ${ghosts.length} ghost session row(s): ${ghosts.join(', ')}`)
    } catch (error) {
      ctx.logger?.warn?.(`archive-manager: ghost-row self-heal skipped: ${String(error)}`)
    }
  }, 'archive-manager: ghost-row self-heal')
}
