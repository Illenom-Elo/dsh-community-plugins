/**
 * dsh-sidebar-fold 源码级自测（不启动 DSH）。
 *
 * 目标行为：只折叠官方侧栏里的全局面板列表（nav.panelList），
 * 不接管整栏折叠，也不碰侧栏其它区域。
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

assert.equal(pkg.name, 'dsh-sidebar-fold')
assert.ok(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'bundle patch 必须在 package.json 里声明')
assert.ok(client.includes("id: 'dsh-sidebar-fold'"), 'client id 要稳定')
assert.ok(client.includes('nav[class*="panelList"]'), '只认官方全局面板列表 nav')
assert.ok(client.includes('host.insertBefore(head, current)'), '表头必须插在列表前')
assert.ok(client.includes('折叠面板列表') && client.includes('展开面板列表'), '折叠/展开两态都要有文案')
assert.ok(client.includes('aria-expanded'), '按钮要同步 aria-expanded')
assert.ok(/\.dsf-panels-head\{[^}]*justify-content:space-between/s.test(client), '按钮在表头右侧')
ok('接线（只折叠面板列表，不碰整栏）')

assert.ok(!client.includes('sidebar.footer.action'), '不再占用侧栏底部动作插槽')
assert.ok(!client.includes('ctx.layout'), '不接管整栏折叠（Mod+B 仍是官方唯一链）')
assert.ok(client.includes('nav.setAttribute(FOLD_ATTR') && client.includes('nav.removeAttribute(FOLD_ATTR'),
  '折叠标记只打在面板列表 nav 上')
assert.ok(!/document\.(body|documentElement)/.test(client), '不得动 body/documentElement')
assert.ok(client.includes("const STORAGE_KEY = 'dsh-sidebar-fold:folded'"), '折叠状态应持久化到 localStorage')
assert.ok(client.includes('localStorage.getItem(STORAGE_KEY)') && client.includes('localStorage.setItem(STORAGE_KEY'), '挂载恢复与切换写入 localStorage')
assert.ok(client.includes('面板 (${count})'), '折叠后应展示隐藏面板数量')
assert.ok(client.includes('new MutationObserver') && client.includes('document.hidden === true'), '应支持 DOM 变更事件驱动并切后台暂停兜底轮询')
assert.ok(client.includes('labelEl.textContent !== nextText') && !client.includes('queueMicrotask'), 'paint 写 textContent 须幂等防死循环，禁止 queueMicrotask 同步重入')
assert.ok(client.includes('clearTimeout(syncTimer)') && client.includes('head.contains(r.target)'), '节流定时器须可撤并忽略表头自身变更')
assert.ok(!/innerHTML|outerHTML/.test(client), '不拼 innerHTML')
assert.ok(!/fetch\(/.test(client), '不需要自造 HTTP 路由')
ok('作用域（单一 nav、状态持久化、零自造路由）')

assert.ok(client.includes('clearInterval(timer)'), '心跳必须可撤')
assert.ok(client.includes('head.remove()') && client.includes('host.removeAttribute(HOST_ATTR)'),
  '卸载要摘表头与宿主标记')
assert.ok(client.includes('styleEl.isConnected') && client.includes('styleEl.remove()'),
  '卸载只清自己那份样式')
assert.ok(client.includes('__dshSidebarFoldDispose'), 'HMR 重挂要先拆旧实例')
assert.ok(host.includes('export function apply') && host.includes("export const name = 'sidebar-fold'"),
  '宿主半要保留 Loader 入口')
ok('清理（表头、标记、样式、心跳全可撤）')

const readme = await fs.readFile(new URL('./README.md', import.meta.url), 'utf8')
assert.ok(readme.includes('面板列表') && readme.includes('nav'), 'README 要写明折叠范围与挂点')
assert.ok(readme.includes('Ctrl+F5') || readme.includes('重开'), 'README 要写生效方式')
ok('文档（范围与边界可查）')

console.log(`\nPASS ${pass}/4 组`)
