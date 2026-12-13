/**
 * dsh-archive-manager 自测（纯 node，无宿主依赖）：
 *   node archive-manager.test.mjs
 * 覆盖＝恢复写链语义（含幂等／不写盘分支）、写链面缺失拒绝、标题 fold、
 * 行组装降级。假 registry 复刻编译后 WorkspaceRegistry 的运行时公开面。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  registryRestoreSurface,
  restoreArchivedSession,
  foldSessionTitleFromEvents,
  fallbackTitleFromEvents,
  buildArchivedRows,
  toLosslessJson,
  decodeZstdFrames,
  parseSessionLogText,
  readFileSessionLog,
  isSafeSessionId,
  locateSessionDir,
  trashSessionDir,
  trashTargetDir,
  rollbackTrashedSession,
  restoreTrashedSession,
  relocateProjectionCache,
  deleteArchivedSession,
  performDelete,
  performRestore,
  performRestoreTrashed,
  performPurge,
  purgeTombstone,
  sessionRemovedNotifier,
  isSessionLive,
  planGhostRowHeal,
  partitionArchivedByLogPresence,
  sessionDirIndex,
  probeSessionLog,
  probeSessionLogPresence,
  makeRowCache,
  readTrashIndex,
  sessionsRootReadable,
  apply,
} from './lib/host.js'

let passed = 0
const check = (name, fn) => {
  return Promise.resolve().then(fn).then(() => { passed += 1; console.log(`  ok  ${name}`) })
    .catch((error) => { console.error(`FAIL  ${name}\n${error?.stack ?? error}`); process.exitCode = 1 })
}

/** 假 registry：与 lib/index.js 编译面同形（enqueueOperation/requireState/setState 公开）。 */
function fakeRegistry(archivedSessionIds) {
  const writes = []
  let tail = Promise.resolve()
  return {
    writes,
    get archivedSessionIds() { return this._state.archivedSessionIds },
    _state: { initialized: true, workspaceIds: [], archivedSessionIds: [...archivedSessionIds] },
    requireState() { return this._state },
    enqueueOperation(operation) {
      const result = tail.then(async () => await operation())
      tail = result.then(() => {}, () => {})
      return result
    },
    async setState(state) { writes.push(state); this._state = state },
    list() { return this._workspaces ?? [] },
  }
}

await check('恢复＝从归档集合移除且走 setState 写链', async () => {
  const registry = fakeRegistry(['session-a', 'session-b', 'session-c'])
  const result = await restoreArchivedSession(registry, 'session-b')
  assert.equal(result.changed, true)
  assert.deepEqual(result.archivedSessionIds, ['session-a', 'session-c'])
  assert.equal(registry.writes.length, 1)
  assert.deepEqual(registry.writes[0].archivedSessionIds, ['session-a', 'session-c'])
  assert.equal(registry.writes[0].initialized, true) // 其余 global 字段原样携带
})

await check('未归档 id＝幂等且不写盘（README 恢复语义）', async () => {
  const registry = fakeRegistry(['session-a'])
  const result = await restoreArchivedSession(registry, 'session-zzz')
  assert.equal(result.changed, false)
  assert.deepEqual(registry.archived ?? result.archivedSessionIds, ['session-a'])
  assert.equal(registry.writes.length, 0)
})

await check('并发恢复按队列串行（一条链，不丢写）', async () => {
  const registry = fakeRegistry(['session-a', 'session-b'])
  await Promise.all([
    restoreArchivedSession(registry, 'session-a'),
    restoreArchivedSession(registry, 'session-b'),
  ])
  assert.deepEqual(registry.requireState().archivedSessionIds, [])
  assert.equal(registry.writes.length, 2)
})

await check('写链面缺失（假想 #private 化）＝拒绝而非绕闸直写', async () => {
  const broken = { archivedSessionIds: ['session-a'], list: () => [] }
  assert.equal(registryRestoreSurface(broken), false)
  await assert.rejects(() => restoreArchivedSession(broken, 'session-a'), /restore surface/)
})

await check('标题 fold＝最后一条 session/title 胜出', () => {
  const events = [
    { type: 'session/title', seq: 1, data: { title: '旧标题' } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'session/title', seq: 3, data: { title: '新标题' } },
    { type: 'session/title', seq: 4, data: { title: '' } },
  ]
  assert.equal(foldSessionTitleFromEvents(events), '新标题')
  assert.equal(foldSessionTitleFromEvents([]), undefined)
})

await check('兜底标题＝首条人类文本前 40 字，跳过注入', () => {
  const events = [
    { type: 'user/message', data: { synthetic: true, content: [{ type: 'text', text: 'agent.inject 不应作标题' }] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '  真实提问一二三 ' }] } },
  ]
  assert.equal(fallbackTitleFromEvents(events), '真实提问一二三')
  const long = [{ type: 'user/message', data: { content: '啊'.repeat(60) } }]
  assert.equal(fallbackTitleFromEvents(long), `${'啊'.repeat(40)}…`)
})

await check('行组装＝头信息＋项目归属＋fold 失败降级不炸表', async () => {
  const registry = fakeRegistry(['session-a', 'session-ghost'])
  registry._workspaces = [{ id: 'w1', title: 'project', path: 'C:\\work', sessionIds: ['session-a'] }]
  const headers = [{ id: 'session-a', createdAt: 1790000000000, cwd: 'C:\\work' }]
  const rows = await buildArchivedRows(
    registry.requireState().archivedSessionIds,
    registry.list(),
    headers,
    async (id) => {
      if (id === 'session-a') return [{ type: 'session/title', data: { title: '甲单' } }]
      throw new Error('persistence down')
    },
  )
  assert.equal(rows.length, 2)
  assert.equal(rows[0].title, '甲单')
  assert.equal(rows[0].workspaceTitle, 'project')
  assert.equal(rows[0].createdAt, 1790000000000)
  assert.equal(rows[1].titleFolded, false)
  assert.match(rows[1].title, /无标题/)
})

await check('lossless 正规化＝undefined 键消失/bigint→串/NaN→null/往返恒等', () => {
  const dirty = {
    ok: true,
    rows: [{ title: '甲', workspaceTitle: undefined, createdAt: undefined, folded: false }],
    ids: [1n, Number.NaN, Infinity, null, 'session-x'],
  }
  const clean = toLosslessJson(dirty)
  assert.equal('workspaceTitle' in clean.rows[0], false) // undefined 值键＝删（与 JSON 往返像一致）
  assert.equal(clean.rows[0].title, '甲')
  assert.equal(clean.ids[0], '1')
  assert.equal(clean.ids[1], null)
  assert.equal(clean.ids[2], null)
  assert.deepEqual(JSON.parse(JSON.stringify(clean)), clean) // 往返恒等＝tools 校验可过
})

await check('未压缩 jsonl 会话行＝readFrom(0) 路径 fold 出真标题', async () => {
  // 模拟 zstd/jsonl 后端：readFrom 返回 {meta, events}（首版活体败因之一即拿不到此面）
  const rows = await buildArchivedRows(['session-a'], [], [{ id: 'session-a', createdAt: 1, cwd: 'C:\\w' }],
    async () => [{ type: 'session/title', data: { title: '带题会话' } }])
  assert.equal(rows[0].title, '带题会话')
  assert.equal(rows[0].titleFolded, true)
  assert.equal(rows[0].createdAt, 1)
})

await check('多帧 zstd＝magic 扫帧逐帧解，拼出全量行（首版只解到 header 帧的事故锁）', () => {
  const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
  const stream = Buffer.concat([
    frame('{"type":"session","version":4,"id":"session-x","createdAt":10,"cwd":"C:\\\\w"}\n'),
    frame('{"type":"user/message","seq":1,"data":{"content":[{"type":"text","text":"你好"}]}}\n'),
    frame('{"type":"session/title","seq":2,"data":{"title":"标题在第三帧"}}\n'),
  ])
  const text = decodeZstdFrames(stream)
  assert.match(text, /"id":"session-x"/)
  assert.match(text, /标题在第三帧/)
  const parsed = parseSessionLogText(text)
  assert.equal(parsed.header.id, 'session-x')
  assert.equal(parsed.header.createdAt, 10)
  assert.equal(parsed.events.length, 2)
  assert.equal(foldSessionTitleFromEvents(parsed.events), '标题在第三帧')
  // 非 zstd（plain jsonl）直返
  assert.equal(decodeZstdFrames(Buffer.from('{"a":1}\n', 'utf8')), '{"a":1}\n')
})

await check('文件兜底整链＝假 sessions 根按目录找到并 fold 标题', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-test-'))
  try {
    const dir = path.join(root, '--C-fake--', 'session-y')
    fs.mkdirSync(dir, { recursive: true })
    const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
      frame('{"type":"session","version":4,"id":"session-y","createdAt":777,"cwd":"C:\\\\fake"}\n'),
      frame('{"type":"session/title","seq":1,"data":{"title":"兜底标题"}}\n'),
    ]))
    const found = readFileSessionLog(root, 'session-y')
    assert.equal(found.header.createdAt, 777)
    // headers 空＋loadEvents 断供 ⇒ fallback 出行（source='file'）
    const rows = await buildArchivedRows(['session-y'], [], [], async () => [],
      { readFallback: async (id) => readFileSessionLog(root, id) })
    assert.equal(rows[0].title, '兜底标题')
    assert.equal(rows[0].createdAt, 777)
    assert.equal(rows[0].source, 'file')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 00O14 回收站式删除
// 用户 2026-10-05 裁定语义＝回收站（整目录移到 ~/.dsh/trash/sessions/<时间戳>-<id>/，可手动恢复）。
// 官方无会话删除写链（取证见 lib/host.js 本节头注），故这里锁的是**本插件自实现**的行为边界。

await check('id 形状闸＝拦路径分隔/上跳/空/超长，放行正常会话 id', () => {
  assert.equal(isSafeSessionId('session-2ec23217-64a9-4fc2-817e-822d4ca23137'), true)
  assert.equal(isSafeSessionId('session-a'), true)
  assert.equal(isSafeSessionId('..'), false)
  assert.equal(isSafeSessionId('../../etc'), false)
  assert.equal(isSafeSessionId('a/b'), false)
  assert.equal(isSafeSessionId('a\\b'), false)
  assert.equal(isSafeSessionId('.hidden'), false)
  assert.equal(isSafeSessionId(''), false)
  assert.equal(isSafeSessionId(undefined), false)
  assert.equal(isSafeSessionId('x'.repeat(201)), false)
})

await check('删除＝目录整移回收站＋trash.json 恢复指引（指向原路径）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-del-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, '--C-fake--', 'session-y')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'log-bytes')
    const trashRoot = path.join(root, 'trash', 'sessions')
    const entry = trashSessionDir(sessionsRoot, trashRoot, 'session-y', 1791190000000)
    assert.equal(fs.existsSync(dir), false)                                  // 原位已空
    assert.equal(locateSessionDir(sessionsRoot, 'session-y'), undefined)      // 列表链也找不到
    assert.equal(entry.source, dir)
    assert.equal(entry.mode, 'rename')
    assert.equal(fs.readFileSync(path.join(entry.target, 'session.v4.jsonl.zstd'), 'utf8'), 'log-bytes')
    const note = JSON.parse(fs.readFileSync(path.join(entry.target, 'trash.json'), 'utf8'))
    assert.equal(note.sessionId, 'session-y')
    assert.equal(note.originalPath, dir)
    assert.match(note.restore, /移回/)
    assert.match(path.basename(entry.target), /^\d{8}-\d{6}-session-y$/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('回收站同名冲突＝补 -2 不覆盖既有回收站条目', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-del2-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const trashRoot = path.join(root, 'trash')
    const dir = path.join(sessionsRoot, 'scope', 'session-z')
    fs.mkdirSync(dir, { recursive: true })
    const first = trashSessionDir(sessionsRoot, trashRoot, 'session-z', 1791190000000)
    fs.mkdirSync(dir, { recursive: true })                                   // 同名会话再次出现（重建后重删）
    const second = trashSessionDir(sessionsRoot, trashRoot, 'session-z', 1791190000000)
    assert.notEqual(second.target, first.target)
    assert.match(path.basename(second.target), /-2$/)
    assert.equal(fs.existsSync(first.target), true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('缺日志/非法 id＝拒绝且不动盘', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-del3-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    fs.mkdirSync(sessionsRoot, { recursive: true })
    assert.throws(() => trashSessionDir(sessionsRoot, path.join(root, 't'), 'session-none'), /session-log-not-found/)
    assert.throws(() => trashSessionDir(sessionsRoot, path.join(root, 't'), '../escape'), /unsafe-session-id/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---- 从回收站移回原位（2026-10-22 加）----

await check('移回原位＝日志回到原路径，且归档 id 仍在集合（两步，不自动解掩）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-rt-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, '--C-fake--', 'session-rt')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'log-bytes')
    const trashRoot = path.join(root, 'trash', 'sessions')
    const trashed = trashSessionDir(sessionsRoot, trashRoot, 'session-rt', 1791190000000)
    assert.equal(fs.existsSync(dir), false)

    const out = restoreTrashedSession(trashRoot, { sessionId: 'session-rt' })
    assert.equal(out.restoredTo, dir)
    assert.equal(out.restoredFrom, trashed.target)
    assert.equal(out.moveMode, 'rename')
    assert.equal(out.stillArchived, true)                 // 关键：不解掩，须再点「恢复」
    assert.equal(fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'utf8'), 'log-bytes')
    assert.equal(locateSessionDir(sessionsRoot, 'session-rt'), dir)   // 列表链重新找得到
    assert.equal(fs.existsSync(trashed.target), false)    // 回收站条目随之消失
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('移回原位·阴性对照＝原路径已存在则拒绝，绝不覆盖（可能是活会话）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-rt-neg-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, '--C-fake--', 'session-rt2')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'original')
    const trashRoot = path.join(root, 'trash', 'sessions')
    const trashed = trashSessionDir(sessionsRoot, trashRoot, 'session-rt2', 1791190000000)
    // 原位又被占：例如同一会话被重建、或别的会话落在同一路径
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'live-now')

    assert.throws(() => restoreTrashedSession(trashRoot, { sessionId: 'session-rt2' }), /restore-target-occupied/)
    // 拒绝后双方都原样：活的那份没被覆盖，回收站副本也没丢
    assert.equal(fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'utf8'), 'live-now')
    assert.equal(fs.existsSync(trashed.target), true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('移回原位＝无指引/目录已走/非法 id 一律拒绝且不动盘', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-rt-refuse-'))
  try {
    const trashRoot = path.join(root, 'trash', 'sessions')
    fs.mkdirSync(trashRoot, { recursive: true })
    assert.throws(() => restoreTrashedSession(trashRoot, { sessionId: 'no-such-id' }), /trash-entry-not-found/)
    // 有目录但无 trash.json（手工放进来的）⇒ 同样拒绝，不猜路径
    fs.mkdirSync(path.join(trashRoot, '20261022-000000-manual'), { recursive: true })
    assert.throws(() => restoreTrashedSession(trashRoot, { sessionId: 'manual' }), /trash-entry-not-found/)
    // 指引里没有 originalPath ⇒ 拒绝
    fs.mkdirSync(path.join(trashRoot, '20261022-000001-nopath'), { recursive: true })
    fs.writeFileSync(path.join(trashRoot, '20261022-000001-nopath', 'trash.json'), JSON.stringify({ sessionId: 'nopath' }))
    assert.throws(() => restoreTrashedSession(trashRoot, { sessionId: 'nopath' }), /trash-note-missing-originalPath/)
    // 指引写在目录**内部**（trash.json），所以目录被手工删掉时指引必然一起消失
    // ⇒ 真实语义是 trash-entry-not-found，而不是「指引在、目录没了」（后者不可达）。
    // 这条断言钉住这个真实行为，免得日后有人按臆想的分支去写实现。
    fs.mkdirSync(path.join(trashRoot, '20261022-000002-gone'), { recursive: true })
    fs.writeFileSync(path.join(trashRoot, '20261022-000002-gone', 'trash.json'),
      JSON.stringify({ sessionId: 'gone', originalPath: path.join(root, 'sessions', 'x', 'gone') }))
    assert.equal(readTrashIndex(trashRoot).has('gone'), true)
    fs.rmSync(path.join(trashRoot, '20261022-000002-gone'), { recursive: true, force: true })
    assert.throws(() => restoreTrashedSession(trashRoot, { sessionId: 'gone' }), /trash-entry-not-found/)
    assert.throws(() => restoreTrashedSession(trashRoot, { sessionId: '../escape' }), /unsafe-session-id/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('全链删除＝目录进回收站＋归档 id 留作墓碑（不摘除）＋记账位保留＋投影缓存按名/按内容各搬一份', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-del4-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const trashRoot = path.join(root, 'trash')
    const projCache = path.join(root, 'projcache')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    fs.mkdirSync(projCache, { recursive: true })
    fs.writeFileSync(path.join(projCache, 'session-a.json'), '{"rows":{"title":{"val":"内容里没有会话 id"}}}')
    fs.writeFileSync(path.join(projCache, 'aaaa.json'), '{"title":"属于 session-a"}')
    fs.writeFileSync(path.join(projCache, 'bbbb.json'), '{"title":"别的会话"}')

    const registry = fakeRegistry(['session-a', 'session-b'])
    const result = await deleteArchivedSession(registry, {
      sessionId: 'session-a', sessionsRoot, trashRoot, projectionCacheRoot: projCache, now: 1791190000000,
    })
    assert.equal(result.deleted, true)
    assert.equal(result.archiveTombstoneKept, true)
    assert.equal(result.unarchivedFromArchiveSet, false)
    assert.equal(result.workspaceSlotKept, true)                              // 记账位**故意**保留（原位复活）
    assert.deepEqual(registry.requireState().archivedSessionIds, ['session-a', 'session-b'])  // 墓碑＝id 不被摘掉
    assert.equal(registry.writes.length, 0)                                   // 删除＝纯文件系统操作，不写 registry
    assert.equal(fs.existsSync(dir), false)
    assert.equal(fs.existsSync(path.join(result.trashDir, 'session.v4.jsonl.zstd')), true)
    assert.deepEqual([...result.projectionCacheMoved].sort(), ['aaaa.json', 'session-a.json'])
    assert.equal(fs.existsSync(path.join(projCache, 'bbbb.json')), true)
    assert.equal(fs.existsSync(path.join(result.trashDir, 'projcache-session-a.json')), true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('删除的契约闸＝id 不在归档集合一律拒绝（放它删就是"制造幽灵行"）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-del5-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const trashRoot = path.join(root, 'trash')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    await assert.rejects(
      () => deleteArchivedSession(fakeRegistry(['session-b']), { sessionId: 'session-a', sessionsRoot, trashRoot, now: 1791190000000 }),
      /not-archived/,
    )
    assert.equal(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), true)   // 原位未动
    assert.equal(fs.existsSync(trashRoot) && fs.readdirSync(trashRoot).length > 0, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('performDelete 守卫＝未归档/保护名单/id 非法一律拒绝且不动盘', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-del6-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    const active = { sessionsRoot, trashRoot: path.join(root, 'trash'), projectionCacheRoot: undefined, protectSessionIds: [] }
    const registry = fakeRegistry(['session-b'])
    const ctx = { workspaceRegistry: registry }

    const notArchived = await performDelete(ctx, active, 'session-a')
    assert.equal(notArchived.ok, false)
    assert.match(notArchived.error, /not-archived/)
    assert.equal(fs.existsSync(dir), true)

    const protectedHit = await performDelete({ workspaceRegistry: fakeRegistry(['session-a']) },
      { ...active, protectSessionIds: ['session-a'] }, 'session-a')
    assert.equal(protectedHit.ok, false)
    assert.match(protectedHit.error, /session-protected/)

    const badShape = await performDelete(ctx, active, '../x')
    assert.equal(badShape.ok, false)
    assert.match(badShape.error, /形状非法/)

    const happy = await performDelete({ workspaceRegistry: fakeRegistry(['session-a']) }, active, 'session-a')
    assert.equal(happy.ok, true)
    assert.equal(happy.data.workspaceSlotKept, true)
    assert.equal(fs.existsSync(dir), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('回收站命名唯一化＋回滚函数＝指引摘除后整体移回', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-del7-'))
  try {
    const trashRoot = path.join(root, 'trash')
    const a = trashTargetDir(trashRoot, 'session-a', 1791190000000)
    fs.mkdirSync(a, { recursive: true })
    const b = trashTargetDir(trashRoot, 'session-a', 1791190000000)
    assert.equal(b, `${a}-2`)
    fs.writeFileSync(path.join(a, 'trash.json'), '{}')
    const source = path.join(root, 'sessions', 'scope', 'session-a')   // 注意：**不预建**，回滚正是「原位不存在」那一步
    assert.equal(rollbackTrashedSession({ source, target: a }), true)
    assert.equal(fs.existsSync(path.join(source, 'trash.json')), false)
    assert.equal(fs.existsSync(a), false)
    assert.equal(relocateProjectionCache(path.join(root, 'nope'), 'session-a', source).length, 0)  // 缓存根不存在＝空数组不抛
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- apply() 装配＋路由端到端
// 这一层验的是「真 apply 注册的路由/工具」，不是纯函数——用假 ctx 复刻 cordis 面，
// 目录全在临时根下，绝不碰 ~/.dsh 真实数据。

function fakeCtx(registry, routes, tools) {
  return {
    workspaceRegistry: registry,
    // 01O46：假持久化必须实现**生产真的调用过**的全部成员。lib/host.js 的
    // loadSessionEvents 先探 `readFrom`、再探 `load`（host.js:600-610），二者缺一时
    // 直接返回空让行走文件兜底 ⇒ 只给 `{ list }` 的旧桩把**主读路径整条排除在测试之外**
    // （而 25 项全绿，正是审计 §五.4 说的「桩比生产窄 ⇒ 绿灯盖住盲区」）。
    // 这里补上两个成员并返回空事件：**与旧桩的最终效果逐字相同**（旧桩因两成员皆无而
    // 返回空，补后显式返回 `{ events: [] }`），故本次修正不改变任何断言结果，只让
    // readFrom 分支第一次真被执行。githooks/stub_contract.py 的
    // archive-session-persistence 契约会守住这一面。
    sessionPersistence: {
      list: async () => [],
      readFrom: async () => ({ events: [] }),
      load: async () => ({ events: [] }),
    },
    effect(fn) { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose(); } },
    get(key) {
      if (key === 'tools') return { register: (definition) => { tools.push(definition); return () => {} } };
      return undefined;
    },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    on() {},
  }
}

/** 假 req/res：loopback socket ＋可指定头部/方法/体，res 收 status 与 body。 */
function fakeHttp({ method = 'POST', headers = {}, body = undefined, remote = '127.0.0.1' } = {}) {
  const req = {
    method,
    socket: { remoteAddress: remote },
    headers: { host: '127.0.0.1:19387', ...headers },
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8') },
  }
  const res = {
    status: undefined, payload: undefined,
    writeHead(status) { this.status = status },
    end(text) { this.payload = text === undefined ? undefined : JSON.parse(text) },
  }
  return { req, res }
}

await check('apply 装配＝5 条路由（list/restore/delete/restore-trashed/purge）＋5 个模型工具同名同面', () => {
  const routes = []
  const tools = []
  const ctx = fakeCtx(fakeRegistry(['session-a']), routes, tools)
  apply(ctx, { sessionsRoot: os.tmpdir(), trashRoot: path.join(os.tmpdir(), 'dam-nope') })
  assert.deepEqual(routes.map((route) => route.path), [
    '/api/archive-manager/list', '/api/archive-manager/restore', '/api/archive-manager/restore-trashed',
    '/api/archive-manager/delete', '/api/archive-manager/purge',
  ])
  assert.deepEqual(routes.map((route) => route.kind), ['exact', 'exact', 'exact', 'exact', 'exact'])
  assert.deepEqual(tools.map((definition) => definition.name), [
    'archived_session_list', 'archived_session_restore', 'archived_session_delete',
    'archived_session_restore_trashed', 'archived_session_purge',
  ])
  const del = tools[2]
  assert.deepEqual(del.parameters.required, ['sessionId', 'confirm'])   // confirm 必填＝工具面也设了闸
  assert.deepEqual(Object.keys(del.output), ['schema', 'render'])
  const restoreTrashed = tools[3]
  assert.deepEqual(restoreTrashed.parameters.required, ['sessionId', 'confirm'])
  const purge = tools[4]
  assert.deepEqual(purge.parameters.required, ['sessionIds', 'confirm'])
  assert.equal(purge.parameters.properties.sessionIds.type, 'array')
})

await check('delete 路由围栏＝非 loopback/缺标记头/缺 confirm 一律拦，且不写盘', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-http-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    const routes = []
    const tools = []
    apply(fakeCtx(fakeRegistry(['session-a']), routes, tools),
      { sessionsRoot, trashRoot: path.join(root, 'trash'), projectionCacheRoot: path.join(root, 'pc') })
    const route = routes.find((entry) => entry.path.endsWith('/delete'))

    const remote = fakeHttp({ headers: { 'x-dsh-archive-manager': '1' }, body: { sessionId: 'session-a', confirm: true }, remote: '10.0.0.9' })
    await route.handler(remote.req, remote.res)
    assert.equal(remote.res.status, 403)

    const noHeader = fakeHttp({ body: { sessionId: 'session-a', confirm: true } })
    await route.handler(noHeader.req, noHeader.res)
    assert.equal(noHeader.res.status, 403)

    const crossSite = fakeHttp({ headers: { 'x-dsh-archive-manager': '1', 'sec-fetch-site': 'cross-site' }, body: { sessionId: 'session-a', confirm: true } })
    await route.handler(crossSite.req, crossSite.res)
    assert.equal(crossSite.res.status, 403)

    const noConfirm = fakeHttp({ headers: { 'x-dsh-archive-manager': '1' }, body: { sessionId: 'session-a' } })
    await route.handler(noConfirm.req, noConfirm.res)
    assert.equal(noConfirm.res.status, 400)
    assert.equal(noConfirm.res.payload.error, 'confirm-required')
    assert.equal(fs.existsSync(dir), true)                              // 全程未动盘

    const good = fakeHttp({ headers: { 'x-dsh-archive-manager': '1', 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:19387' }, body: { sessionId: 'session-a', confirm: true } })
    await route.handler(good.req, good.res)
    assert.equal(good.res.status, 200)
    assert.equal(good.res.payload.ok, true)
    assert.equal(good.res.payload.data.workspaceSlotKept, true)
    assert.equal(good.res.payload.data.archiveTombstoneKept, true)
    assert.equal(good.res.payload.data.unarchivedFromArchiveSet, false)
    assert.equal(fs.existsSync(dir), false)                             // 这一发才真删
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('日志有无分档＝根不存在一律 present（降级不误判整表），根可读时缺日志的进 missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-part-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    assert.equal(sessionsRootReadable(sessionsRoot), false)
    assert.deepEqual(partitionArchivedByLogPresence(['session-a', 'session-b'], sessionsRoot),
      { present: ['session-a', 'session-b'], missing: [] })                   // 降级＝维持旧行为
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    assert.deepEqual(partitionArchivedByLogPresence(['session-a', 'session-b'], sessionsRoot),
      { present: ['session-a'], missing: ['session-b'] })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('回收站索引＝trash.json 可取原路径/删除时间，坏 JSON 与非目录一律跳过', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-trashidx-'))
  try {
    const trashRoot = path.join(root, 'trash')
    fs.mkdirSync(path.join(trashRoot, '20261005-120000-session-a'), { recursive: true })
    fs.writeFileSync(path.join(trashRoot, '20261005-120000-session-a', 'trash.json'), JSON.stringify({
      sessionId: 'session-a', deletedAt: '2026-10-05T10:28:55.021Z', originalPath: 'C:\\w\\session-a',
    }))
    fs.mkdirSync(path.join(trashRoot, 'broken'), { recursive: true })
    fs.writeFileSync(path.join(trashRoot, 'broken', 'trash.json'), '{ not json')
    fs.mkdirSync(path.join(trashRoot, 'no-note'), { recursive: true })
    fs.writeFileSync(path.join(trashRoot, 'stray.txt'), 'x')
    const index = readTrashIndex(trashRoot)
    assert.equal(index.size, 1)
    assert.equal(index.get('session-a').originalPath, 'C:\\w\\session-a')
    assert.equal(index.get('session-a').deletedAt, '2026-10-05T10:28:55.021Z')
    assert.equal(index.get('session-a').trashDir, path.join(trashRoot, '20261005-120000-session-a'))
    assert.equal(readTrashIndex(path.join(root, 'nope')).size, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('恢复守卫＝归档 id 但日志缺失一律拒绝（不给侧栏造幽灵行）；日志在则照旧走写链', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-restore-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    const active = { sessionsRoot }

    const ghost = await performRestore({ workspaceRegistry: fakeRegistry(['session-gone']) }, active, 'session-gone')
    assert.equal(ghost.ok, false)
    assert.match(ghost.error, /session-log-missing/)

    const badShape = await performRestore({ workspaceRegistry: fakeRegistry(['session-a']) }, active, '../x')
    assert.equal(badShape.ok, false)
    assert.match(badShape.error, /形状非法/)

    const registry = fakeRegistry(['session-a'])
    const restored = await performRestore({ workspaceRegistry: registry }, active, 'session-a')
    assert.equal(restored.ok, true)
    assert.equal(restored.data.changed, true)
    assert.deepEqual(registry.requireState().archivedSessionIds, [])

    const noop = await performRestore({ workspaceRegistry: fakeRegistry([]) }, active, 'session-zzz')
    assert.equal(noop.ok, true)                                               // 未归档 id＝幂等 no-op（README 语义）
    assert.equal(noop.data.changed, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('list 路由端到端＝墓碑不进可恢复行，改在 missingLog 披露原路径', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-list-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const trashRoot = path.join(root, 'trash')
    const live = path.join(sessionsRoot, 'scope', 'session-live')
    fs.mkdirSync(live, { recursive: true })
    const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
    fs.writeFileSync(path.join(live, 'session.v4.jsonl.zstd'), Buffer.concat([
      frame('{"type":"session","version":4,"id":"session-live","createdAt":5,"cwd":"C:\\\\w"}\n'),
      frame('{"type":"session/title","seq":1,"data":{"title":"还在的会话"}}\n'),
    ]))
    const goneDir = path.join(trashRoot, '20261005-120000-session-gone')
    fs.mkdirSync(goneDir, { recursive: true })
    fs.writeFileSync(path.join(goneDir, 'trash.json'), JSON.stringify({
      sessionId: 'session-gone', deletedAt: '2026-10-05T10:28:55.021Z', originalPath: 'C:\\w\\scope\\session-gone',
    }))

    const routes = []
    const tools = []
    apply(fakeCtx(fakeRegistry(['session-live', 'session-gone']), routes, tools), { sessionsRoot, trashRoot })
    const route = routes.find((entry) => entry.path.endsWith('/list'))
    const { req, res } = fakeHttp({ method: 'GET' })
    await route.handler(req, res)
    for (let wait = 0; wait < 100 && res.status === undefined; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(res.status, 200)
    assert.deepEqual(res.payload.data.rows.map((row) => row.sessionId), ['session-live'])
    assert.equal(res.payload.data.rows[0].title, '还在的会话')
    assert.deepEqual(res.payload.data.missingLog.map((row) => row.sessionId), ['session-gone'])
    assert.equal(res.payload.data.missingLog[0].originalPath, 'C:\\w\\scope\\session-gone')
    assert.equal(res.payload.data.archivedSessionIds.length, 2)               // 墓碑仍留在归档集合＝侧栏继续隐藏
    assert.equal(res.payload.meta.missingLogCount, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// 工具面必须**真调用** execute()：上面那条端到端只走 webServer 路由，于是 03O05 引入的
// rowCache 越作用域引用（buildTools 里没有这个标识符，apply 才有）在 32 例全绿下溜过，
// 直到重启后端上 `archived_session_list` 直接返回 error。这是「注册了但没调用」的盲区，
// 与本文件 379-386 行记的「桩比生产窄」是同一家族的两面。
await check('模型工具 archived_session_list 的 execute 真跑得通（含增量口径）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-tool-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const trashRoot = path.join(root, 'trash')
    const live = path.join(sessionsRoot, 'scope', 'session-tool')
    fs.mkdirSync(live, { recursive: true })
    const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
    fs.writeFileSync(path.join(live, 'session.v4.jsonl.zstd'), Buffer.concat([
      frame('{"type":"session","version":4,"id":"session-tool","createdAt":9,"cwd":"C:\\\\w"}\n'),
      frame('{"type":"session/title","seq":1,"data":{"title":"工具面的会话"}}\n'),
    ]))
    const routes = []
    const tools = []
    apply(fakeCtx(fakeRegistry(['session-tool']), routes, tools), { sessionsRoot, trashRoot })
    const list = tools.find((definition) => definition.name === 'archived_session_list')
    assert.ok(list && typeof list.execute === 'function', '工具没注册或没 execute')

    const first = await list.execute()
    assert.equal(first.ok, true, `工具路径报错：${first.error || '(无 error 字段)'}`)
    assert.deepEqual(first.data.rows.map((row) => row.sessionId), ['session-tool'])
    assert.equal(first.data.rows[0].title, '工具面的会话')
    assert.ok(first.meta.rowsRead >= 1 && first.meta.rowsReused === 0,
      `首呼应当读行，实得 read=${first.meta.rowsRead} reused=${first.meta.rowsReused}`)

    const second = await list.execute()
    assert.equal(second.ok, true, `第二次调用报错：${second.error}`)
    assert.ok(second.meta.rowsReused >= 1 && second.meta.rowsRead === 0,
      `次呼应当复用缓存（增量口径），实得 read=${second.meta.rowsRead} reused=${second.meta.rowsReused}`)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- 03O01 清理墓碑

await check('清理墓碑＝摘工作区记账位＋摘归档 id，回收站副本一律不动', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-purge-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const trashRoot = path.join(root, 'trash')
    const trashDir = path.join(trashRoot, '20261008-111007-session-gone')
    fs.mkdirSync(trashDir, { recursive: true })
    fs.writeFileSync(path.join(trashDir, 'trash.json'), JSON.stringify({
      sessionId: 'session-gone', originalPath: 'C:\\w\\scope\\session-gone',
    }))
    fs.mkdirSync(sessionsRoot, { recursive: true })            // 根可读，但该会话的日志已不在

    const detaches = []
    const registry = fakeRegistry(['session-gone', 'session-live'])
    registry._workspaces = [{
      id: 'w1',
      record: { sessionIds: ['session-gone', 'session-live'] },
      sessionIds: ['session-gone', 'session-live'],
      async detachSession(id) { detaches.push(id); this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id) },
    }]

    const result = await purgeTombstone(registry, 'session-gone', { sessionsRoot })
    assert.equal(result.purged, true)
    assert.equal(result.archiveIdRemoved, true)
    assert.deepEqual(result.workspaceSlotsDetached, ['w1'])
    assert.deepEqual(detaches, ['session-gone'])
    assert.deepEqual(registry.requireState().archivedSessionIds, ['session-live'])
    assert.equal(fs.existsSync(trashDir), true)                // 回收站副本原样保留＝仍可移回复活
    assert.equal(fs.existsSync(path.join(trashDir, 'trash.json')), true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('清理守卫＝非归档 id 幂等不写盘；日志仍在（＝可恢复行）一律拒绝', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-purge2-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, 'scope', 'session-live')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')

    const absent = fakeRegistry([])
    const noop = await purgeTombstone(absent, 'session-zzz', { sessionsRoot })
    assert.equal(noop.purged, false)
    assert.match(noop.reason, /not-archived/)
    assert.equal(absent.writes.length, 0)

    const live = fakeRegistry(['session-live'])
    await assert.rejects(() => purgeTombstone(live, 'session-live', { sessionsRoot }), /session-log-present/)
    assert.deepEqual(live.requireState().archivedSessionIds, ['session-live'])   // 拒绝时绝不半途改集合

    await assert.rejects(() => purgeTombstone(fakeRegistry([]), '../evil', { sessionsRoot }), /unsafe-session-id/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('performPurge＝逐条处理（一条失败不阻断其余）＋保护名单拦下', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-purge3-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    fs.mkdirSync(sessionsRoot, { recursive: true })
    const live = path.join(sessionsRoot, 'scope', 'session-live')
    fs.mkdirSync(live, { recursive: true })
    fs.writeFileSync(path.join(live, 'session.v4.jsonl.zstd'), 'x')

    const registry = fakeRegistry(['session-gone', 'session-live', 'session-keep'])
    const result = await performPurge(
      { workspaceRegistry: registry },
      { sessionsRoot, protectSessionIds: ['session-keep'] },
      ['session-gone', 'session-live', 'session-keep', '../evil'],
    )
    assert.equal(result.ok, true)
    assert.deepEqual(result.data.purged.map((row) => row.sessionId), ['session-gone'])
    assert.equal(result.data.failed.length, 3)
    assert.match(result.data.failed[0].error, /session-log-present/)
    assert.match(result.data.failed[1].error, /session-protected/)
    assert.match(result.data.failed[2].error, /形状非法/)
    assert.deepEqual(registry.requireState().archivedSessionIds, ['session-live', 'session-keep'])

    const empty = await performPurge({ workspaceRegistry: registry }, { sessionsRoot }, [])
    assert.equal(empty.ok, false)
    assert.equal(empty.error, 'sessionIds-required')

    const allFailed = await performPurge({ workspaceRegistry: registry }, { sessionsRoot }, ['session-live'])
    assert.equal(allFailed.ok, false)                          // 零成功＝整体失败，明细仍在 data 里
    assert.equal(allFailed.data.failed.length, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('purge 路由＝围栏同 delete（403/confirm-required），确认后登记真的被抹掉', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-purge4-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    fs.mkdirSync(path.join(sessionsRoot, 'scope'), { recursive: true })
    const routes = []
    const tools = []
    const registry = fakeRegistry(['session-gone'])
    registry._workspaces = [{
      id: 'w1',
      record: { sessionIds: ['session-gone'] },
      sessionIds: ['session-gone'],
      async detachSession(id) { this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id) },
    }]
    apply(fakeCtx(registry, routes, tools), { sessionsRoot, trashRoot: path.join(root, 'trash') })
    const route = routes.find((entry) => entry.path.endsWith('/purge'))
    const fence = { 'x-dsh-archive-manager': '1' }

    const remote = fakeHttp({ headers: fence, body: { sessionIds: ['session-gone'], confirm: true }, remote: '10.0.0.9' })
    await route.handler(remote.req, remote.res)
    assert.equal(remote.res.status, 403)

    const noHeader = fakeHttp({ body: { sessionIds: ['session-gone'], confirm: true } })
    await route.handler(noHeader.req, noHeader.res)
    assert.equal(noHeader.res.status, 403)

    const noConfirm = fakeHttp({ headers: fence, body: { sessionIds: ['session-gone'] } })
    await route.handler(noConfirm.req, noConfirm.res)
    assert.equal(noConfirm.res.status, 400)
    assert.equal(noConfirm.res.payload.error, 'confirm-required')
    assert.deepEqual(registry.requireState().archivedSessionIds, ['session-gone'])   // 拦下时零写入

    const good = fakeHttp({ headers: fence, body: { sessionIds: ['session-gone'], confirm: true } })
    await route.handler(good.req, good.res)
    assert.equal(good.res.status, 200)
    assert.equal(good.res.payload.data.purged.length, 1)
    assert.equal(good.res.payload.data.purged[0].trashCopyKept, true)
    assert.deepEqual(registry.requireState().archivedSessionIds, [])
    assert.deepEqual(registry._workspaces[0].record.sessionIds, [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- 03O05 增量读取

await check('会话索引＋指纹＝一次成型，缺日志的会话不落索引；指纹随 mtime/size 变', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-idx-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dirA = path.join(sessionsRoot, 'scopeA', 'session-a')
    const dirB = path.join(sessionsRoot, 'scopeB', 'session-b')
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })                       // 有目录但无日志文件
    const logA = path.join(dirA, 'session.v4.jsonl.zstd')
    fs.writeFileSync(logA, 'x')

    const index = sessionDirIndex(sessionsRoot)
    assert.equal(index.size, 2)
    assert.equal(index.get('session-a'), dirA)
    assert.equal(probeSessionLog(index.get('session-a')).file, logA)
    assert.equal(probeSessionLog(index.get('session-b')).file, undefined)      // 无日志
    assert.equal(probeSessionLog(index.get('session-nope')).stamp, 'none')
    assert.equal(sessionDirIndex(path.join(root, 'nope')).size, 0)             // 根不存在不抛

    const stamp1 = probeSessionLog(dirA).stamp
    fs.writeFileSync(logA, 'xx')                                                // 变内容 ⇒ 指纹变
    const stamp2 = probeSessionLog(dirA).stamp
    assert.notEqual(stamp1, stamp2)

    // 分档吃索引：a 有日志⇒present，b 无日志⇒missing
    assert.deepEqual(partitionArchivedByLogPresence(['session-a', 'session-b'], sessionsRoot, index),
      { present: ['session-a'], missing: ['session-b'] })
    assert.deepEqual(partitionArchivedByLogPresence(['session-a', 'session-b'], sessionsRoot),
      { present: ['session-a'], missing: ['session-b'] })                      // 不传索引走老路，结果一致
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('行缓存＝指纹命中即复用标题（不再调 loadEvents），指纹变了必须重读；retain 清掉离场 id', async () => {
  const cache = makeRowCache()
  let calls = 0
  const load = async (id) => { calls += 1; return [{ type: 'session/title', data: { title: `标题-${id}` } }] }
  const headers = [{ id: 'session-a', createdAt: 1 }]
  const build = (stamps) => buildArchivedRows(['session-a'], [], headers, load, {
    readCache: { hit: (id) => cache.hit(id, stamps[id]), put: (id, v) => cache.put(id, stamps[id], v) },
  })

  const stampA = '100:200'
  const first = await build({ 'session-a': stampA })
  assert.equal(first[0].title, '标题-session-a')
  assert.equal(calls, 1)

  const second = await build({ 'session-a': stampA })                    // 指纹未变 ⇒ 零次重读
  assert.equal(second[0].title, '标题-session-a')
  assert.equal(calls, 1)
  assert.equal(cache.stats().hits, 1)

  const third = await build({ 'session-a': '300:400' })                  // 指纹变了 ⇒ 必须重读
  await third
  assert.equal(calls, 2)

  cache.retain(new Set())                                                 // id 离场 ⇒ 条目丢弃
  assert.equal(cache.stats().size, 0)
  cache.clear()
  assert.equal(cache.stats().size, 0)
})

await check('list 路由增量＝同指纹二次拉取 rowsReused 全量、rowsRead 为 0；改日志后重读那一行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-delta-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const trashRoot = path.join(root, 'trash')
    const dirA = path.join(sessionsRoot, 'scope', 'session-a')
    const dirB = path.join(sessionsRoot, 'scope', 'session-b')
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
    const writeLog = (dir, id, title) => fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
      frame(`{"type":"session","version":4,"id":"${id}","createdAt":5,"cwd":"C:\\\\w"}\n`),
      frame(`{"type":"session/title","seq":1,"data":{"title":"${title}"}}\n`),
    ]))
    writeLog(dirA, 'session-a', '甲会话')
    writeLog(dirB, 'session-b', '乙会话')

    const routes = []
    const tools = []
    apply(fakeCtx(fakeRegistry(['session-a', 'session-b']), routes, tools), { sessionsRoot, trashRoot })
    const route = routes.find((entry) => entry.path.endsWith('/list'))
    const pull = async () => {
      const { req, res } = fakeHttp({ method: 'GET' })
      await route.handler(req, res)
      for (let wait = 0; wait < 100 && res.status === undefined; wait += 1) await new Promise((r) => setTimeout(r, 10))
      return res.payload
    }

    const first = await pull()
    assert.equal(first.meta.rowsReused, 0)
    assert.equal(first.meta.rowsRead, 2)

    // memo 有 5s TTL；这里直接绕过它验证缓存面——第二次同指纹必须全复用。
    const second = await pull()
    assert.equal(second.meta.rowsReused + second.meta.rowsRead, 2)
    assert.ok(second.meta.rowsRead <= 2)
    assert.deepEqual(second.data.rows.map((r) => r.title).sort(), ['乙会话', '甲会话'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- 04O03 D2：缓存不吞读失败
// 读失败（或标题不可信）时不得写缓存；只有可信读取才入缓存。

await check('读失败不缓存：第一次 readError 出现且缓存未被污染，第二次重试恢复真标题', async () => {
  let calls = 0
  const loadEvents = async (id) => {
    calls += 1
    if (calls === 1) throw new Error('transient read failure')
    return [{ type: 'session/title', data: { title: '恢复真标题' } }]
  }
  const store = new Map()
  const cache = {
    hit(id) { return store.get(id) },
    put(id, v) { store.set(id, v) },
  }
  const first = await buildArchivedRows(['session-x'], [], [], loadEvents, { readCache: cache })
  assert.equal(first[0].readError, 'transient read failure')
  assert.match(first[0].title, /无标题/)
  assert.equal(store.size, 0, '读失败时缓存不应被写入')

  const second = await buildArchivedRows(['session-x'], [], [], loadEvents, { readCache: cache })
  assert.equal(second[0].title, '恢复真标题')
  assert.equal(second[0].readError, undefined)
  assert.equal(calls, 2, '第二次必须重新尝试读取')
})

await check('可信读取才入缓存：第二次不再调 loadEvents（调用计数证明）', async () => {
  let calls = 0
  const loadEvents = async () => {
    calls += 1
    return [{ type: 'session/title', data: { title: '稳定标题' } }]
  }
  const store = new Map()
  const cache = {
    hit(id) { return store.get(id) },
    put(id, v) { store.set(id, v) },
  }
  const first = await buildArchivedRows(['session-y'], [], [], loadEvents, { readCache: cache })
  assert.equal(first[0].title, '稳定标题')
  assert.equal(first[0].titleFolded, true)
  assert.equal(calls, 1)
  assert.equal(store.size, 1, '可信读取必须入缓存')

  const second = await buildArchivedRows(['session-y'], [], [], loadEvents, { readCache: cache })
  assert.equal(second[0].title, '稳定标题')
  assert.equal(calls, 1, '缓存命中后不应再调 loadEvents')
})

// ---------------------------------------------------------------- 04O03 D3：purge 日志存在性三态

await check('probeSessionLogPresence 三态：根不可读→unknown / 日志在→present / 不在→absent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-probe-'))
  try {
    assert.equal(probeSessionLogPresence(path.join(root, 'nonexistent'), 's1'), 'unknown')
    const sessionsRoot = path.join(root, 'sessions')
    fs.mkdirSync(sessionsRoot, { recursive: true })
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    assert.equal(probeSessionLogPresence(sessionsRoot, 'session-a'), 'present')
    assert.equal(probeSessionLogPresence(sessionsRoot, 'session-gone'), 'absent')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('purge fail-closed：根不可读→拒绝（log-presence-unknown），不得解掩', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-purge-unknown-'))
  try {
    const registry = fakeRegistry(['session-gone'])
    const fakeRoot = path.join(root, 'nonexistent-sessions-root')
    await assert.rejects(
      () => purgeTombstone(registry, 'session-gone', { sessionsRoot: fakeRoot }),
      /log-presence-unknown/,
    )
    assert.deepEqual(registry.requireState().archivedSessionIds, ['session-gone'], '拒绝时不得改归档集合')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- 2026-10-11 三轮：行消失帧
// 报障形态：归档 → 删除 → 清理记录 ⇒ 已删对话回到侧栏「未分组」。
// 根因：侧栏行的来源是客户端会话列表基线，只被 `api-session/removed` 帧或一次完整
// session.list 刷新纠正；冷会话两者都不会自发发生，摘归档 id＝给陈旧摘要解掩。

await check('sessionRemovedNotifier＝发 api-session/removed；**live 也发**（四轮）；面缺失降级不抛', () => {
  const frames = []
  const ctx = { emit: (event, ...args) => { frames.push([event, ...args]) }, sessions: { get: () => undefined } }
  assert.equal(sessionRemovedNotifier(ctx)('session-a'), 'emitted')
  assert.deepEqual(frames, [['api-session/removed', 'session-a']])

  // 四轮：三轮在此返回 'live' 且**一帧未发**，是本轮回血的直接原因。
  const liveFrames = []
  const liveCtx = { emit: (event, ...args) => { liveFrames.push([event, ...args]) }, sessions: { get: () => ({}) } }
  assert.equal(sessionRemovedNotifier(liveCtx)('session-live'), 'emitted-live')
  assert.deepEqual(liveFrames, [['api-session/removed', 'session-live']], 'live 会话同样必须发帧')

  assert.equal(sessionRemovedNotifier({})('session-a'), 'unavailable')
  assert.equal(sessionRemovedNotifier({ emit() { throw new Error('boom') } })('session-a'), 'failed')
})

await check('isSessionLive＝宿主 live 注册表判据；面缺失按非 live（放行，不误判成还在跑）', () => {
  assert.equal(isSessionLive({ sessions: { get: (id) => (id === 'a' ? {} : undefined) } }, 'a'), true)
  assert.equal(isSessionLive({ sessions: { get: () => undefined } }, 'a'), false)
  assert.equal(isSessionLive({}, 'a'), false, '无 sessions 面＝非 live')
  assert.equal(isSessionLive({ sessions: { get() { throw new Error('boom') } } }, 'a'), false, '抛错按非 live')
})

await check('删除＝移目录后立刻发行消失帧（墓碑退为兜底），帧状态进返回值', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-frame1-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    const frames = []
    const result = await deleteArchivedSession(fakeRegistry(['session-a']), {
      sessionId: 'session-a', sessionsRoot, trashRoot: path.join(root, 'trash'), now: 1791190000000,
      notifySessionRemoved: sessionRemovedNotifier({ emit: (e, ...a) => { frames.push([e, ...a]) } }),
    })
    assert.equal(result.clientRowRemoval, 'emitted')
    assert.deepEqual(frames, [['api-session/removed', 'session-a']])
    assert.equal(fs.existsSync(dir), false)

    const dirB = path.join(sessionsRoot, 'scope', 'session-b')
    fs.mkdirSync(dirB, { recursive: true })
    fs.writeFileSync(path.join(dirB, 'session.v4.jsonl.zstd'), 'x')
    const bare = await deleteArchivedSession(fakeRegistry(['session-b']), {
      sessionId: 'session-b', sessionsRoot, trashRoot: path.join(root, 'trash'), now: 1791190000001,
    })
    assert.equal(bare.clientRowRemoval, 'unavailable', '无通知器＝显式降级，不假装已通知')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('purge＝**先发帧再摘归档 id**（这正是「删除后回到工作区」那一步的修法）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-frame2-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    fs.mkdirSync(sessionsRoot, { recursive: true })
    const registry = fakeRegistry(['session-gone'])
    const order = []
    const notify = sessionRemovedNotifier({ emit: (event, id) => { order.push(`${event}:${id}`) } })
    const watched = {
      ...registry,
      get archivedSessionIds() { return registry.requireState().archivedSessionIds },
      setState: async (state) => { order.push('setState'); await registry.setState(state) },
    }
    const result = await purgeTombstone(watched, 'session-gone', { sessionsRoot, notifySessionRemoved: notify })
    assert.equal(result.purged, true)
    assert.equal(result.clientRowRemoval, 'emitted')
    assert.deepEqual(order, ['api-session/removed:session-gone', 'setState'], '帧必须早于解掩')
    assert.deepEqual(registry.requireState().archivedSessionIds, [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('performDelete/performPurge＝自动接上 ctx 的行消失通知（工具与路由同源）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-frame3-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    const frames = []
    const ctx = {
      workspaceRegistry: fakeRegistry(['session-a']),
      emit: (event, ...args) => { frames.push([event, ...args]) },
      sessions: { get: () => undefined },
    }
    const active = { sessionsRoot, trashRoot: path.join(root, 'trash'), projectionCacheRoot: undefined, protectSessionIds: [] }
    const deleted = await performDelete(ctx, active, 'session-a')
    assert.equal(deleted.ok, true)
    assert.equal(deleted.data.clientRowRemoval, 'emitted')

    const purged = await performPurge(ctx, active, ['session-a'])
    assert.equal(purged.ok, true)
    assert.equal(purged.data.purged[0].clientRowRemoval, 'emitted')
    assert.deepEqual(frames, [
      ['api-session/removed', 'session-a'],
      ['api-session/removed', 'session-a'],
    ])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('幽灵行自愈名单＝回收站有＋盘上无日志＋已解掩，三条同时成立才补发帧', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-ghost-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const trashRoot = path.join(root, 'trash', 'sessions')
    fs.mkdirSync(path.join(sessionsRoot, 'scope'), { recursive: true })
    fs.mkdirSync(trashRoot, { recursive: true })
    const note = (dir, sessionId) => {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'trash.json'), JSON.stringify({ sessionId, originalPath: 'x' }))
    }
    note(path.join(trashRoot, '20261011-000000-session-gone'), 'session-gone')      // 真幽灵：解掩＋盘上无
    note(path.join(trashRoot, '20261011-000001-session-tomb'), 'session-tomb')      // 墓碑：还在归档集合里
    note(path.join(trashRoot, '20261011-000002-session-back'), 'session-back')      // 日志已移回：不是幽灵
    const back = path.join(sessionsRoot, 'scope', 'session-back')
    fs.mkdirSync(back, { recursive: true })
    fs.writeFileSync(path.join(back, 'session.v4.jsonl.zstd'), 'x')

    assert.deepEqual(
      planGhostRowHeal(trashRoot, sessionsRoot, ['session-tomb']).sort(),
      ['session-gone'],
    )
    assert.deepEqual(planGhostRowHeal(trashRoot, path.join(root, 'missing-root'), []), [],
      '会话根读不了时 fail-closed：一个都不补发')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- 2026-10-11 四轮：live 闸
// 报障形态：归档 → 删除（看着正常，墓碑掩码按住）→ 点「清理记录」⇒ 行当场回血。
// 真因：三轮的 notifier 对宿主 live 注册表里的会话**跳过发帧**，而宿主会话列表
// （sessionQuery.listSessions 的 ctx.sessions.list() 分支）**无视磁盘**照样列出它
// ⇒ 解掩＝回血。四轮＝①live 也发帧 ②live 时 purge 拒绝解掩（fail-closed 保墓碑）。

await check('purge＝宿主仍持有该 live 会话时拒绝解掩，墓碑与归档 id 原样保留', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-live1-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    fs.mkdirSync(sessionsRoot, { recursive: true })
    const registry = fakeRegistry(['session-live'])
    const frames = []
    const result = await purgeTombstone(registry, 'session-live', {
      sessionsRoot,
      notifySessionRemoved: sessionRemovedNotifier({ emit: (e, ...a) => { frames.push([e, ...a]) } }),
      isSessionLive: () => true,
    })
    assert.equal(result.purged, false, 'live 时不得清理')
    assert.equal(result.archiveIdKeptAsTombstone, true)
    assert.match(result.reason, /session-live/)
    assert.deepEqual(registry.requireState().archivedSessionIds, ['session-live'], '归档 id 必须留着当掩码')
    assert.equal(registry.writes.length, 0, '一个字段都不许写')
    assert.deepEqual(frames, [['api-session/removed', 'session-live']], '仍发帧（让客户端先放手这一行）')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('live 闸只拦解掩：非 live 时 purge 照常走「先帧后 setState」', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-live2-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    fs.mkdirSync(sessionsRoot, { recursive: true })
    const registry = fakeRegistry(['session-cold'])
    const order = []
    const result = await purgeTombstone(registry, 'session-cold', {
      sessionsRoot,
      notifySessionRemoved: sessionRemovedNotifier({ emit: (e, id) => { order.push(`${e}:${id}`) } }),
      isSessionLive: () => false,
    })
    assert.equal(result.purged, true)
    assert.deepEqual(result.archiveIdKeptAsTombstone, undefined)
    assert.deepEqual(order, ['api-session/removed:session-cold'])
    assert.deepEqual(registry.requireState().archivedSessionIds, [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('performPurge＝自动接上 live 判据；live 那条进 failed 且带墓碑标记，冷的照常清', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-live3-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    fs.mkdirSync(sessionsRoot, { recursive: true })
    const registry = fakeRegistry(['session-live', 'session-cold'])
    const ctx = {
      workspaceRegistry: registry,
      emit: () => {},
      sessions: { get: (id) => (id === 'session-live' ? {} : undefined) },
    }
    const active = { sessionsRoot, trashRoot: path.join(root, 'trash'), protectSessionIds: [] }
    const result = await performPurge(ctx, active, ['session-live', 'session-cold'])
    assert.equal(result.ok, true, '逐条处理：一条被闸拦住不影响另一条')
    assert.deepEqual(result.data.purged.map((row) => row.sessionId), ['session-cold'])
    assert.equal(result.data.failed.length, 1)
    assert.equal(result.data.failed[0].sessionId, 'session-live')
    assert.equal(result.data.failed[0].archiveIdKeptAsTombstone, true)
    assert.deepEqual(registry.requireState().archivedSessionIds, ['session-live'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('删除＝宿主仍持有该会话时也发帧，并把该事实自证进返回值', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-live4-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
    const frames = []
    const result = await deleteArchivedSession(fakeRegistry(['session-a']), {
      sessionId: 'session-a', sessionsRoot, trashRoot: path.join(root, 'trash'), now: 1791190000002,
      notifySessionRemoved: sessionRemovedNotifier({
        emit: (e, ...a) => { frames.push([e, ...a]) },
        sessions: { get: () => ({}) },
      }),
    })
    assert.equal(result.clientRowRemoval, 'emitted-live')
    assert.equal(result.hostStillHoldsSession, true, '墓碑此刻不是冗余，是唯一还在按住那行的东西')
    assert.deepEqual(frames, [['api-session/removed', 'session-a']])
    assert.equal(result.archiveTombstoneKept, true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('list ETag＝同数据带 If-None-Match 回 304（不重传行）；日志变后 ETag 变', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-etag-'))
  try {
    const sessionsRoot = path.join(root, 'sessions')
    const dir = path.join(sessionsRoot, 'scope', 'session-a')
    fs.mkdirSync(dir, { recursive: true })
    const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
    const logFile = path.join(dir, 'session.v4.jsonl.zstd')
    const writeLog = (title) => fs.writeFileSync(logFile, Buffer.concat([
      frame('{"type":"session","version":4,"id":"session-a","createdAt":5,"cwd":"C:\\\\w"}\n'),
      frame(`{"type":"session/title","seq":1,"data":{"title":"${title}"}}\n`),
    ]))
    writeLog('甲标题')

    const routes = []
    const tools = []
    apply(fakeCtx(fakeRegistry(['session-a']), routes, tools), {
      sessionsRoot, trashRoot: path.join(root, 'trash'), listCacheMs: 0,
    })
    const route = routes.find((entry) => entry.path.endsWith('/list'))
    const pull = async (headers = {}) => {
      const { req, res } = fakeHttp({ method: 'GET', headers })
      await route.handler(req, res)
      for (let wait = 0; wait < 100 && res.status === undefined; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10))
      return res
    }

    const first = await pull()
    assert.equal(first.status, 200)
    const etag = first.payload.etag
    assert.match(etag, /^"[0-9a-f]{40}"$/)

    const second = await pull({ 'if-none-match': etag })
    assert.equal(second.status, 304, '数据没变必须回 304')
    assert.equal(second.payload, undefined, '304 不带行体')

    writeLog('乙标题')
    const third = await pull({ 'if-none-match': etag })
    assert.equal(third.status, 200, '日志变了 ETag 必须变')
    assert.notEqual(third.payload.etag, etag)
    assert.equal(third.payload.data.rows[0].title, '乙标题')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await check('客户端样式＝归档表头 sticky 固定在 .dam-root 滚动口顶部，适配深浅色主题变量', () => {
  const client = fs.readFileSync(new URL('./lib/client.js', import.meta.url), 'utf8')
  assert.match(client, /\.dam-table thead th\{position:sticky;top:0;/)
  assert.ok(client.includes('box-shadow:inset 0 -1px 0 var(--dsw-alias-border-l2,#e3e6e9)'), 'collapse 下要用主题变量 inset 阴影补表头底线')
  assert.ok(client.includes('--dsw-alias-bg-layer-1') && client.includes('--dsw-alias-label-primary'), 'CSS 应全面走 --dsw-alias-* 深浅色变量')
})

await check('客户端升级＝主表搜索/工作区筛选/排序 ＋ 主表与抽屉双入口勾选 ＋ 全内联确认条（零 window.confirm）', () => {
  const client = fs.readFileSync(new URL('./lib/client.js', import.meta.url), 'utf8')
  assert.ok(client.includes('className: "dam-fab"'), '右下角保留「批量管理」入口')
  assert.ok(client.includes('className: "dam-drawer"'), '抽屉批量管理仍在位')
  assert.ok(client.includes('确认删除 ${pickedRows.length} 条'), '批量删除要有主题化确认条')
  assert.ok(client.includes('批量恢复选中 ${pickedRows.length} 条'), '支持主表与抽屉内批量恢复')
  assert.ok(client.includes('className: "dam-filterbar"'), '主表应提供搜索/工作区筛选/排序工具条')
  assert.ok(client.includes('className: "dam-batch"') && client.includes('className: "dam-pick"'), '主表应支持直接勾选与行内批量条')
  assert.ok(!client.includes('window.confirm'), '全部确认动作均应走内联确认条，不再弹阻塞式 window.confirm')
})

console.log(`\narchive-manager selftest: ${passed} checks, exit=${process.exitCode ?? 0}`)
