/**
 * dsh-schedule-batch 源码级自测（不启动 DSH、不触碰真任务目录）。
 *
 * 判据只钉三件事实：
 * ① 只走官方 remote schedule 的 catalog／delete，没有自造路由或任务存储；
 * ② 没有把官方不存在的 pause/resume/restart/create 写成按钮；
 * ③ 浮层只挂在官方任务页（activePanelId === 'schedules'），且注册在 shell.overlay。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

let pass = 0
function ok(name) {
  pass += 1
  console.log(`  ✔ ${name}`)
}

const client = await fs.readFile(new URL('./lib/client.js', import.meta.url), 'utf8')
const host = await fs.readFile(new URL('./lib/index.js', import.meta.url), 'utf8')
const pkg = JSON.parse(await fs.readFile(new URL('./package.json', import.meta.url), 'utf8'))

assert.equal(pkg.name, 'dsh-schedule-batch')
assert.ok(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'bundle patch 必须在 package.json 里声明')
assert.ok(client.includes('window.__ModuleLoader__.load'), 'client 半要走 DSH 的模块加载入口')
assert.ok(client.includes("id: 'dsh-schedule-batch'"), '客户端 id 要稳定')
assert.ok(client.includes("const OFFICIAL_PANEL_ID = 'schedules'"), '页判定必须钉官方 main panel id')
assert.ok(!client.includes("slots.inject('sidebar.panellist'"), '批量入口不注册侧栏（用户口径：只在自动化任务页上做）')
assert.ok(!client.includes("slots.inject('main'"), '不另开 main 面板（批量处理发生在官方任务页）')
assert.ok(client.includes("slots.inject('shell.overlay'"), '批量入口要挂在官方任务页的 shell.overlay')
assert.ok(client.includes('activePanelId === OFFICIAL_PANEL_ID'), '浮层只在官方任务页出现')
ok('接线（bundle／client id／shell.overlay 浮层／schedules 页判定；无侧栏与 main 入口）')

assert.ok(client.includes('remoteSchedule.catalog()'), '目录必须读官方 catalog')
assert.ok(client.includes('remoteSchedule.delete({ sessionId: record.sessionId, id: record.id })'),
  '删除必须逐条带上原会话绑定走官方 delete')
assert.ok(client.includes('const pickKey = (record) =>'), 'L5-10：勾选键必须是 sessionId+id 复合键')
assert.ok(client.includes('records.map(pickKey)') && client.includes('picked.has(pickKey(record))'),
  'L5-10：存活收剪／勾选判定／删除目标都走复合键')
assert.ok(!/picked\.has\(record\.id\)/.test(client), 'L5-10：不得再按裸 record.id 判勾选（id 碰撞会同选同删）')
assert.ok(client.includes('failed.map((item) => pickKey(item.record))'), 'L5-10：失败保留勾选也用复合键')
assert.ok(!client.includes('fetch('), '不得自造 HTTP 路由')
assert.ok(!client.includes('postAction'), '不得复制面板路由')
assert.ok(!client.includes('localStorage') && !client.includes('indexedDB'), '不得另存一份任务目录')
ok('读写面（官方 catalog／delete，零自造路由）')

assert.ok(!/schedule\.(?:update|create|pause|resume|restart)/.test(client),
  '官方 remote 没有这些接口，不得写成按钮或调用')
assert.ok(client.includes('没有暂停／启动／重启'), '边界要在界面里显式写出来')
assert.ok(!client.includes('remoteSchedule.update') && !client.includes('remoteSchedule.create'),
  '官方 remote 没有 update／create 可调，本插件不得尝试')
ok('边界（不伪造启动/暂停；显式说明官方限制）')

assert.ok(!/innerHTML|outerHTML/.test(client), '只走 React 文本节点，不拼 HTML')
assert.ok(client.includes("className: 'dsb-confirm'"), '批量删除要有显式红色确认条')
assert.ok(client.includes('`确认删除 ${picked.size} 个`'), '确认条要写明确认按钮文案')
assert.ok(client.includes('const inject = [\'slots\', \'layout\', \'remote\', \'remote.schedule\']'),
  '依赖面要显式（slots／layout／remote＋remote.schedule；缺 remote 父服务会让浮层注入抛错）')
assert.ok(client.includes('var(--dsw-alias-state-error-primary') && client.includes('color-mix(in srgb'), '确认条应适配深浅色主题变量')
assert.ok(client.includes('展开正文') && client.includes('copyPrompt'), '任务行应支持展开完整正文与一键复制')
assert.ok(client.includes('quickCleanInactive') && client.includes('sortBy'), '工具条应支持一键清理已结束与排序')
assert.ok(client.includes('document.hidden === true'), '页面切后台时应暂停 5s 轮询')
assert.ok(host.includes('export function apply'), '宿主半要保留 Loader 入口')
assert.ok(host.includes("export const name = 'schedule-batch'"))
ok('安全与加载（无 innerHTML；依赖显式；宿主入口成立）')

const readme = await fs.readFile(new URL('./README.md', import.meta.url), 'utf8')
assert.ok(readme.includes('没有暂停／启动／重启') || readme.includes('**暂停／启动／重启**'),
  'README 要写明官方限制')
ok('文档（限制与用法可查）')

console.log(`\nPASS ${pass}/5 组`)
