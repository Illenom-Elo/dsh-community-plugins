/**
 * 借-09 交接新鲜度闸 · 机检驱动（2026-10-24；2026-10-28 降级为只提醒不拦截后重写）
 *
 * 为什么单独成文件而不是塞进 archive-manager.test.mjs：变异臂要**改 host.js 源码**生成
 * 临时副本再 import，与常规断言混在一处会互相污染（且临时副本必须落在独立目录）。
 *
 * 2026-10-28 H 裁定「这个不应该拦截」：删除是回收站式、可逆的；共享板 §〇 的新鲜度
 * 不该硬拦本地清理。本文件据此把判据改成——过期**必须出提醒**、删除**必须照做**；
 * 变异臂随之改为抓「提醒被吞」「force 被松散真值静默」这两类新假闸。
 *
 * 判据形态＝功能臂 A–F ＋ 变异臂 M1–M5。**变异臂是硬判据的一部分**：
 * 光功能臂全绿不算数——把被测缺陷植回去必须翻红，否则这条判据根本没在测东西
 * （借-07 的教训：判据单独跑是绿的，整条链路却根本没进）。
 *
 * 跑法：node dsh-plugins/dsh-archive-manager/handoff-freshness.gate.mjs
 * 退出码：0＝功能臂全绿且变异臂全红；非 0＝有臂不合预期（详见末尾逐臂读数）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOST = new URL('./lib/host.js', import.meta.url)
const HOST_SRC = fs.readFileSync(HOST, 'utf8')

let pass = 0
const arms = []
/** 记一条臂的结果（ok=false 记入失败，但不中断其余臂）。 */
function arm(id, fn) {
  return Promise.resolve().then(fn)
    .then(() => { pass += 1; arms.push(`${id}: PASS`) })
    .catch((error) => {
      arms.push(`${id}: FAIL - ${String(error?.message ?? error).split('\n')[0]}`)
      process.exitCode = 1
    })
}

function tmpdir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dam-hf-${tag}-`))
}

/** 造一份带 §〇 块的板面文本（三字段齐全，与取数层 _fmt_handoff_block 渲染同形）。 */
function boardWithHandoff(progress = 'P1') {
  return [
    '# 协作交接板', '',
    '## 〇、当前交接（覆盖写，≤4096 B；换会话前必须更新）', '',
    `> **进度**：${progress}`, '> **下一步**：N1', '> **卡点**：B1', '',
    '## 一、当前认领', '', '| 模块 | 执行者 | 状态 |', '',
  ].join('\n')
}

const real = await import(`file:///${HOST.pathname.replace(/^\//, '')}`)

// ---------------------------------------------------------------- 功能臂

await arm('A 首见放行+落指纹', () => {
  const root = tmpdir('a')
  try {
    const boardFile = path.join(root, 'board.md')
    const stateFile = path.join(root, 'state.json')
    fs.writeFileSync(boardFile, boardWithHandoff(), 'utf8')
    const now = 1_700_000_000_000
    const gate = real.checkHandoffFreshness({ boardFile, stateFile, now })
    assert.equal(gate.ok, true)
    assert.equal(gate.fresh, true)
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(state[gate.fingerprint], now)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await arm('B ≤2h 判新鲜 / >2h 判过期且文案含 §〇', () => {
  const root = tmpdir('b')
  try {
    const boardFile = path.join(root, 'board.md')
    const stateFile = path.join(root, 'state.json')
    fs.writeFileSync(boardFile, boardWithHandoff(), 'utf8')
    const t0 = 1_700_000_000_000
    assert.equal(real.checkHandoffFreshness({ boardFile, stateFile, now: t0 }).ok, true)
    assert.equal(real.checkHandoffFreshness({ boardFile, stateFile, now: t0 + 2 * 3600_000 - 1000 }).ok, true,
      '恰好 2h 内判新鲜（阈值是「超过」）')
    const over = real.checkHandoffFreshness({ boardFile, stateFile, now: t0 + 3 * 3600_000 })
    assert.equal(over.ok, false, '3h 未更新必须判过期')
    assert.match(over.error, /§〇/, '机检判据明文要求：提醒文案含「§〇」')
    assert.match(over.error, /3\.0h/)
    assert.match(over.error, /本次删除不受影响/, '2026-10-28 起只提醒不拦：文案必须说清不阻断删除')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await arm('C 改回新鲜后同调用通过', () => {
  const root = tmpdir('c')
  try {
    const boardFile = path.join(root, 'board.md')
    const stateFile = path.join(root, 'state.json')
    const t0 = 1_700_000_000_000
    fs.writeFileSync(boardFile, boardWithHandoff('旧进度'), 'utf8')
    assert.equal(real.checkHandoffFreshness({ boardFile, stateFile, now: t0 }).ok, true)
    fs.writeFileSync(boardFile, boardWithHandoff('新进度'), 'utf8')
    const after = real.checkHandoffFreshness({ boardFile, stateFile, now: t0 + 10 * 3600_000 })
    assert.equal(after.ok, true, '交接内容变了即刷新，必须放行')
    assert.equal(after.stale_hours, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await arm('D force 严格布尔 + 留痕', () => {
  const root = tmpdir('d')
  try {
    const boardFile = path.join(root, 'board.md')
    const stateFile = path.join(root, 'state.json')
    const ledger = path.join(root, 'force.jsonl')
    fs.writeFileSync(boardFile, boardWithHandoff(), 'utf8')
    const t0 = 1_700_000_000_000
    real.checkHandoffFreshness({ boardFile, stateFile, now: t0 })
    for (const bad of [1, 'true', 'yes', {}, []]) {
      assert.equal(real.checkHandoffFreshness({ boardFile, stateFile, now: t0 + 5 * 3600_000, force: bad }).ok, false,
        `force=${JSON.stringify(bad)} 非严格 true，不得静默提醒`)
    }
    const forced = real.checkHandoffFreshness({ boardFile, stateFile, now: t0 + 5 * 3600_000, force: true })
    assert.equal(forced.ok, true)
    assert.equal(forced.forced, true)
    assert.ok(real.appendHandoffForceLedger({ handoffForceLedger: ledger }, 'session-x', forced))
    const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].sessionId, 'session-x')
    assert.equal(rows[0].action, 'archived_session_delete.force')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await arm('E 无板面/无 §〇 ⇒ 判过期（出提醒，不抛）', () => {
  const root = tmpdir('e')
  try {
    const stateFile = path.join(root, 'state.json')
    const missing = real.checkHandoffFreshness({ boardFile: path.join(root, 'nope.md'), stateFile })
    assert.equal(missing.ok, false, '板面不存在必须判过期（不 fail-open）')
    assert.match(missing.error, /§〇/)
    const noBlock = path.join(root, 'nosec.md')
    fs.writeFileSync(noBlock, '# 板\n\n## 一、当前认领\n', 'utf8')
    const g = real.checkHandoffFreshness({ boardFile: noBlock, stateFile })
    assert.equal(g.ok, false, '无 §〇 块必须判过期')
    assert.match(g.error, /§〇/)
    fs.writeFileSync(stateFile, '{ 这不是 JSON', 'utf8')
    const boardFile = path.join(root, 'board.md')
    fs.writeFileSync(boardFile, boardWithHandoff(), 'utf8')
    assert.equal(real.checkHandoffFreshness({ boardFile, stateFile }).ok, true, '状态损坏按首见处理，不抛')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

await arm('F 指纹不认排版抖动；陈旧只提醒不拦（force 静默＋留痕）', async () => {
  const root = tmpdir('f')
  try {
    const boardFile = path.join(root, 'board.md')
    const stateFile = path.join(root, 'state.json')
    const ledger = path.join(root, 'force.jsonl')
    fs.writeFileSync(boardFile, boardWithHandoff(), 'utf8')
    assert.equal(
      real.handoffFingerprint(boardWithHandoff().replace(/\n\n/g, '\n\n\n').split('\n')),
      real.handoffFingerprint(boardWithHandoff().split('\n')),
      '空行增减属排版抖动，不算「交接变了」')

    const sessionsRoot = path.join(root, 'sessions')
    const mk = (id) => {
      const dir = path.join(sessionsRoot, 'scope', id)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
      return dir
    }
    const ids = ['session-a', 'session-b', 'session-c']
    const fakeRegistry = (archived) => {
      const state = { archivedSessionIds: archived }
      return {
        archivedSessionIds: archived,
        enqueueOperation: async (fn) => fn(),
        requireState: () => state,
        setState: async (next) => Object.assign(state, next),
      }
    }
    const active = {
      sessionsRoot, trashRoot: path.join(root, 'trash'), projectionCacheRoot: undefined,
      protectSessionIds: [], handoffBoardFile: boardFile, handoffStateFile: stateFile,
      handoffMaxStaleHours: 2, handoffForceLedger: ledger,
    }
    const ctx = { workspaceRegistry: fakeRegistry(ids) }
    const dirA = mk('session-a')
    const first = await real.performDelete(ctx, active, 'session-a')
    assert.equal(first.ok, true, '首见判新鲜，删除通过')
    assert.equal(first.data.handoffWarning, undefined, '新鲜时不得带提醒')
    assert.equal(fs.existsSync(dirA), false)

    // 把 first_seen_at 回拨到 3h 前（模拟「这块交接已停留 3 小时」）
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    for (const k of Object.keys(state)) state[k] -= 3 * 3600_000
    fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8')
    const dirB = mk('session-b')
    const stale = await real.performDelete(ctx, active, 'session-b')
    assert.equal(stale.ok, true, '2026-10-28 起交接过期只提醒，不拒删')
    assert.match(stale.data.handoffWarning?.message ?? '', /§〇/)
    assert.match(stale.data.handoffWarning?.message ?? '', /3\.0h/)
    assert.equal(fs.existsSync(dirB), false, '过期时也要真的把目录移走')
    assert.equal(fs.existsSync(ledger), false, '仅提醒不算 force，不写留痕')

    mk('session-c')
    const forced = await real.performDelete(ctx, active, 'session-c', { force: true })
    assert.equal(forced.ok, true)
    assert.equal(forced.data.handoffWarning, undefined, 'force:true 静默本次提醒')
    const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].sessionId, 'session-c')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- 变异臂
// 每个变异器把 host.js 里一处判据改坏，写临时副本后 import；
// 断言「变异体表现出缺陷」＝证明功能臂真在测这一点。

const MUTANTS = {
  // M1：无 §〇 时改成 fail-open
  M1_fail_open: (s) => s.replace(
    "if (fingerprint === null) {\n    return { fresh: false, stale_hours: null, fingerprint: null, reason: 'no-handoff' }",
    "if (fingerprint === null) {\n    return { fresh: true, stale_hours: 0, fingerprint: null, reason: 'no-handoff' }"),
  // M2：阈值比较恒假 ⇒ 永不陈旧
  M2_never_stale: (s) => s.replace('if (staleHours > maxStaleHours) {', 'if (false) {'),
  // M3：force 用松散真值 ⇒ 'yes' 也能把提醒静默掉
  M3_force_sloppy: (s) => s.replace('force: options.force === true,', 'force: Boolean(options.force),'),
  // M4：提醒被吞 ⇒ 过期时不再带 handoffWarning（2026-10-28 新语义下的假闸形态）
  M4_warning_dropped: (s) => s.replace('    if (gate.ok !== true) {', '    if (false) {'),
  // M5：force 放行不留痕（锚点带上下文，避免命中函数定义自身；保持语法可解析）
  M5_no_ledger: (s) => s.replace('      appendHandoffForceLedger(active, sessionId, gate)\n',
    '      void 0 // 变异：留痕被去掉\n'),
}

const mutantRoot = tmpdir('mut')
async function loadMutant(id) {
  const file = path.join(mutantRoot, `${id}.mjs`)
  const mutated = MUTANTS[id](HOST_SRC)
  assert.notEqual(mutated, HOST_SRC, `变异器 ${id} 没改动源码（锚点失配）⇒ 该臂无效`)
  fs.writeFileSync(file, mutated, 'utf8')
  return import(`file:///${file.replace(/\\/g, '/')}?v=${Date.now()}`)
}

try {
  await arm('M1 植回 fail-open ⇒ 无 §〇 被判新鲜（翻红）', async () => {
    const m = await loadMutant('M1_fail_open')
    assert.equal(m.evaluateHandoffFreshness({ boardLines: ['# x'], state: {} }).fresh, true,
      '变异体：无 §〇 也判新鲜')
    assert.equal(real.evaluateHandoffFreshness({ boardLines: ['# x'], state: {} }).fresh, false,
      '真实实现：无 §〇 必须判不新鲜（对照）')
  })

  await arm('M2 植回永不陈旧 ⇒ 3h 仍放行（翻红）', async () => {
    const m = await loadMutant('M2_never_stale')
    const lines = boardWithHandoff().split('\n')
    const fp = real.handoffFingerprint(lines)
    assert.equal(m.evaluateHandoffFreshness({ boardLines: lines, state: { [fp]: 0 }, now: 9e12 }).fresh, true,
      '变异体：陈旧也判新鲜')
    assert.equal(real.evaluateHandoffFreshness({ boardLines: lines, state: { [fp]: 0 }, now: 9e12 }).fresh, false,
      '真实实现：陈旧必须判不新鲜（对照）')
  })

  await arm('M3 植回松散 force ⇒ force:yes 也能静默提醒（翻红）', async () => {
    const m = await loadMutant('M3_force_sloppy')
    const root = tmpdir('m3')
    try {
      const boardFile = path.join(root, 'b.md')
      const stateFile = path.join(root, 's.json')
      const ledger = path.join(root, 'f.jsonl')
      fs.writeFileSync(boardFile, boardWithHandoff(), 'utf8')
      const fp = real.handoffFingerprint(boardWithHandoff().split('\n'))
      const sessionsRoot = path.join(root, 'sessions')
      const mk = (id) => {
        const dir = path.join(sessionsRoot, 'scope', id)
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
      }
      const state = { archivedSessionIds: ['session-3'] }
      const reg = { archivedSessionIds: ['session-3'], enqueueOperation: async (f) => f(), requireState: () => state, setState: async (n) => Object.assign(state, n) }
      const active = {
        sessionsRoot, trashRoot: path.join(root, 'trash'), protectSessionIds: [],
        handoffBoardFile: boardFile, handoffStateFile: stateFile, handoffForceLedger: ledger,
      }
      fs.writeFileSync(stateFile, JSON.stringify({ [fp]: 0 }), 'utf8')
      mk('session-3')
      const mutant = await m.performDelete({ workspaceRegistry: reg }, active, 'session-3', { force: 'yes' })
      assert.equal(mutant.ok, true)
      assert.equal(mutant.data.handoffWarning, undefined, '变异体：force:yes 也把提醒静默了')

      fs.writeFileSync(stateFile, JSON.stringify({ [fp]: 0 }), 'utf8')
      mk('session-3')
      const control = await real.performDelete({ workspaceRegistry: reg }, active, 'session-3', { force: 'yes' })
      assert.equal(control.ok, true)
      assert.match(control.data.handoffWarning?.message ?? '', /§〇/,
        '真实实现：force:yes 不得静默提醒（对照）')
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  await arm('M4 植回吞提醒 ⇒ 过期删除不再带 handoffWarning（翻红）', async () => {
    const m = await loadMutant('M4_warning_dropped')
    const root = tmpdir('m4')
    try {
      const boardFile = path.join(root, 'b.md')
      const stateFile = path.join(root, 's.json')
      fs.writeFileSync(boardFile, boardWithHandoff(), 'utf8')
      const fp = real.handoffFingerprint(boardWithHandoff().split('\n'))
      fs.writeFileSync(stateFile, JSON.stringify({ [fp]: 0 }), 'utf8')   // 极陈旧
      const sessionsRoot = path.join(root, 'sessions')
      const mk = (id) => {
        const dir = path.join(sessionsRoot, 'scope', id)
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
      }
      const state = { archivedSessionIds: ['session-4'] }
      const reg = { archivedSessionIds: ['session-4'], enqueueOperation: async (f) => f(), requireState: () => state, setState: async (n) => Object.assign(state, n) }
      const active = {
        sessionsRoot, trashRoot: path.join(root, 'trash'), protectSessionIds: [],
        handoffBoardFile: boardFile, handoffStateFile: stateFile, handoffForceLedger: path.join(root, 'f.jsonl'),
      }
      mk('session-4')
      const mutant = await m.performDelete({ workspaceRegistry: reg }, active, 'session-4')
      assert.equal(mutant.ok, true)
      assert.equal(mutant.data.handoffWarning, undefined, '变异体：交接过期却不出提醒')

      mk('session-4')
      const control = await real.performDelete({ workspaceRegistry: reg }, active, 'session-4')
      assert.equal(control.ok, true, '真实实现：过期也删')
      assert.match(control.data.handoffWarning?.message ?? '', /§〇/, '真实实现：过期必须带提醒（对照）')
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  await arm('M5 植回去留痕 ⇒ force 放行后账本为空（翻红）', async () => {
    const m = await loadMutant('M5_no_ledger')
    const root = tmpdir('m5')
    try {
      const boardFile = path.join(root, 'b.md')
      const stateFile = path.join(root, 's.json')
      const ledger = path.join(root, 'f.jsonl')
      fs.writeFileSync(boardFile, boardWithHandoff(), 'utf8')
      const fp = real.handoffFingerprint(boardWithHandoff().split('\n'))
      fs.writeFileSync(stateFile, JSON.stringify({ [fp]: 0 }), 'utf8')
      const sessionsRoot = path.join(root, 'sessions')
      const dir = path.join(sessionsRoot, 'scope', 'session-5')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
      const state = { archivedSessionIds: ['session-5'] }
      const reg = { archivedSessionIds: ['session-5'], enqueueOperation: async (f) => f(), requireState: () => state, setState: async (n) => Object.assign(state, n) }
      const active = {
        sessionsRoot, trashRoot: path.join(root, 'trash'), protectSessionIds: [],
        handoffBoardFile: boardFile, handoffStateFile: stateFile, handoffForceLedger: ledger,
      }
      assert.equal((await m.performDelete({ workspaceRegistry: reg }, active, 'session-5', { force: true })).ok, true)
      assert.equal(fs.existsSync(ledger), false, '变异体：force 放行却没留痕')

      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x')
      fs.writeFileSync(stateFile, JSON.stringify({ [fp]: 0 }), 'utf8')
      assert.equal((await real.performDelete({ workspaceRegistry: reg }, active, 'session-5', { force: true })).ok, true)
      assert.equal(fs.existsSync(ledger), true, '真实实现：force 放行必须留痕（对照）')
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
} finally {
  if (fs.existsSync(mutantRoot)) fs.rmSync(mutantRoot, { recursive: true, force: true })
}

console.log(arms.map((a) => `  ${a}`).join('\n'))
console.log(`\nhandoff-freshness gate: ${pass}/${arms.length} arms passed, exit=${process.exitCode ?? 0}`)
