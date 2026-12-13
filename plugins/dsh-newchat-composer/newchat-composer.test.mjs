/**
 * dsh-newchat-composer 自测（node newchat-composer.test.mjs）。
 *
 * v3 的核心断言是**「首帧之前就在文档里」这一性质本身**：
 * 修复由宿主半注册 `webserver/index-inject` 的 style 行交付（宿主交付首页即写入
 * `<head>`，桌面载体由 shell 在 `__DSH_BOOT_READY__` resolve 前 append），浏览器半
 * 只保留同一份规则作兜底。因此除常规接线外，还锁死三条回归：
 *   ① 两半的规则正文必须**逐字一致**（不然兜底与主路径会视觉分叉）；
 *   ② 规则不得依赖任何**本插件 JS 写入**的属性（否则又会退回「等 JS 打标」的延迟）；
 *   ③ 选择器必须限定 hero 作用域，且声明为 `background:inherit`（与聊天窗口同路径，
 *      不是 transparent——那样会丢掉伪元素比卡片大出的那圈）。
 *
 * 不依赖真实浏览器：内置最小 DOM 桩与最小 cordis ctx 桩。
 */
import assert from 'node:assert/strict'

let pass = 0
const ok = (label) => { pass += 1; console.log(`  ✔ ${label}`) }

// ---- 最小 DOM 桩 -------------------------------------------------------------------
class El {
  constructor(tag = '') {
    this.tagName = tag.toUpperCase()
    this.id = ''
    this.parentElement = null
    this.textContent = ''
    this._children = []
  }
  appendChild(c) { this._children.push(c); c.parentElement = this; return c }
  remove() {
    const p = this.parentElement
    if (!p) return
    const i = p._children.indexOf(this)
    if (i >= 0) p._children.splice(i, 1)
    this.parentElement = null
  }
  get isConnected() { let e = this; while (e) { if (e === head) return true; e = e.parentElement } return false }
}

const root = new El('html')
const head = new El('head'); root.appendChild(head)
const body = new El('body'); root.appendChild(body)

globalThis.document = {
  documentElement: root,
  head,
  body,
  createElement: (tag) => new El(tag),
  // 只认仍在文档里的节点（真实 DOM 语义）：否则「重挂删样式」这个缺陷会被桩掩盖
  getElementById: (id) => head._children.find((c) => c.id === id && c.isConnected) ?? null,
}
globalThis.window = {}

// ---- 最小 cordis ctx 桩 -------------------------------------------------------------
function makeCtx() {
  const listeners = new Map()
  const effects = []
  return {
    listeners,
    effects,
    on(name, fn) {
      const arr = listeners.get(name) ?? []
      arr.push(fn)
      listeners.set(name, arr)
      return () => { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1) }
    },
    effect(cb, label) { const dispose = cb(); effects.push({ label, dispose }); return dispose },
    emit(name, ...args) { for (const fn of [...(listeners.get(name) ?? [])]) fn(...args) },
  }
}

// ---- 宿主半：把规则交给 webserver/index-inject --------------------------------------
const host = await import('./lib/index.js')
assert.equal(host.name, 'newchat-composer')
const hostCss = host.NEWCHAT_COMPOSER_STYLE
assert.equal(typeof hostCss, 'string', '宿主半应导出规则正文常量')

const ctx = makeCtx()
let hostThrew = false
try { host.apply(ctx) } catch { hostThrew = true }
assert.equal(hostThrew, false, '宿主半 apply 不应抛（无 webServer 的 profile 里也要能激活）')
assert.equal(ctx.effects.length, 1, '宿主半应恰好注册一个 effect')

const table = []
ctx.emit('webserver/index-inject', table)
assert.equal(table.length, 1, '注入表应恰好收到一行')
assert.equal(table[0].kind, 'style', '行 kind 必须是 style（宿主 renderRow 的 head <style> 分支）')
assert.equal(table[0].text, hostCss, '行正文应等于导出的常量')
ok('宿主半：注册 index-inject style 行（head <style>，应用挂载前生效）')

const emitName = 'webserver/index-inject'
ctx.effects[0].dispose()
assert.equal((ctx.listeners.get(emitName) ?? []).length, 0, 'effect 拆解后监听应摘净')
ok('宿主半：effect 拆解摘净监听（重挂不留双份）')

// ---- 载入 client 半 -----------------------------------------------------------------
let spec = null
globalThis.window.__ModuleLoader__ = { load: (s) => { spec = s } }
await import('./lib/client.js')
assert.ok(spec && spec.id === 'dsh-newchat-composer', 'client 半应向宿主注册 id=dsh-newchat-composer')
const client = spec.factory(() => ({}))
ok('client 半注册（id 正确、factory 可求值）')

// ---- apply 接线 ---------------------------------------------------------------------
client.apply({})
assert.ok(document.getElementById('dsh-newchat-composer-style') !== null, 'apply 应注入样式')
assert.equal(typeof window.__dshNewchatComposerDispose, 'function', 'apply 应挂上 dispose')
ok('apply 接线（注入样式＋挂 dispose）')

const styleText = document.getElementById('dsh-newchat-composer-style').textContent
const rule = styleText.split('\n').find((l) => l.includes('::after') && l.includes('{')) ?? ''

// ---- 关键不变量①：两半规则逐字一致（兜底与主路径不得分叉）----------------------------
assert.equal(styleText, hostCss, '浏览器半的规则正文必须与宿主半注入行逐字一致')
ok('两半规则逐字一致（宿主注入行 ≡ 浏览器半兜底样式）')

// ---- 关键不变量②：规则不得依赖本插件 JS 写入的属性（零延迟）-------------------------
assert.ok(!/data-dsh-/.test(styleText), '规则不得依赖本插件 JS 打标的属性，否则重新引入首帧灰闪')
assert.ok(rule.includes('::after{background:inherit !important}'),
  `规则应把 ::after 底色置 inherit 且带 !important，实际：${rule}`)
assert.ok(!rule.includes('transparent'), 'hero 态应与聊天窗口同路径（inherit），不是 transparent')
assert.ok(rule.includes('[data-phase="hero"]') && rule.includes('[data-composer-card]'),
  '选择器须用宿主 React 渲染的语义属性（data-phase／data-composer-card），精确锁定 hero')
assert.ok(rule.includes('[class*="composerStack"]') && rule.includes('[class*="Hero"]'),
  '选择器须留类名语义后缀兜底（哈希前缀随版本变、后缀稳定）')
ok('零延迟不变量：纯宿主语义选择器、无插件 JS 属性依赖、仅 hero 作用域')

// ---- debug 契约 ---------------------------------------------------------------------
const d = window.__dshNewchatComposerDebug()
assert.equal(d.version, 'v3')
assert.equal(d.pureCss, true)
assert.equal(d.styleInjected, true)
assert.equal(d.hostInjectionRow, 'webserver/index-inject')
assert.ok(d.selector.includes('[data-composer-card]'))
assert.equal(d.css, hostCss)
ok('debug 契约（version／pureCss／宿主注入行／selector／css）')

// ---- 重挂（HMR）样式仍在 + dispose 摘干净 --------------------------------------------
client.apply({})
assert.ok(document.getElementById('dsh-newchat-composer-style') !== null, '重挂后样式必须仍在册')
assert.equal(head._children.length, 1, '重挂后在册样式应恰好一份')
ok('重挂后样式仍在册（先 dispose 再注入的顺序不变量）')

window.__dshNewchatComposerDispose()
assert.equal(document.getElementById('dsh-newchat-composer-style'), null, 'dispose 应摘掉样式')
assert.equal(head._children.length, 0)
ok('dispose 摘样式')

console.log(`\ndsh-newchat-composer 自测：${pass} 项全过`)
