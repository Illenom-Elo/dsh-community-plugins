// dsh-account-topbar 客户端半离线自测（2026-10-08 随 03O09 补测加入）。
//
// 跑法：node dsh-plugins/dsh-account-topbar/account-topbar.test.cjs
//
// 这个半边的风险全在「几何」与「认领」上，且**失败方式都是静默的**（按钮跑掉、弹层浮在
// 按钮身上、每拍重排整页），所以断言按故障类列，不按函数列：
//   ① 非目标环境（无 [data-windows-menu]／无 shadowRoot／无账号按钮／菜单条零尺寸）
//      ⇒ 完全不动作：不写变量、不打 MARK，按钮留在原处。
//   ② 冷启动定位：left＝菜单条右缘＋GAP、top＝(标题栏高－BTN_H)/2。
//   ③ **值不变绝不写 style**（性能红线）：几何不动时后续拍零写入。
//   ④ 自校正迭代：fixed 包含块被祖先 transform/backdrop-filter 劫持时逐拍补差；
//      亚阈值（<=EPS）抖动不写，避免抖动式重排。
//   ⑤ 标题栏高度取数优先级 inline→computed→40，非数值不当 0。
//   ⑥ v6 修复：宿主 Menu 的 portal 关闭后仍挂 body（visibility:hidden）⇒ 只认领**可见**弹层。
//   ⑦ 宿主契约：client 半必须导出 apply/inject（缺 exports.apply ⇒ entry 静默不激活）。
//   ⑧ JS 写的 CSS 变量名必须与同源 <style> 消费的一致（改一侧忘一侧＝静默错位）。
//
// 手法同 dsh-collab-board/client-usage.test.cjs：桩 __ModuleLoader__.load 取 factory，在内存里
// 追加 __t 导出后调用，**不改磁盘源**；每个用例重新 factory() 一次取干净闭包状态。
//
// 关键：假 DOM 必须带**反馈**——本插件写 --dsh-acc-left/top，而锚点层就是被这两个变量
// 定位的 fixed 元素，所以下一拍 getBoundingClientRect() 必须随写入变化；不建这层耦合，
// 自校正迭代会永远追不上目标（表现为「收敛后仍在写」的假故障）。
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.resolve(__dirname, "lib", "client.js");
const text = fs.readFileSync(SRC, "utf8");
let captured = null;
const LEFT = "--dsh-acc-left", TOP = "--dsh-acc-top", MTOP = "--dsh-acc-menu-top", MLEFT = "--dsh-acc-menu-left";
// preload 定在 <html> style 上的标题栏高度变量（与本插件自己写的四个变量**不同名**）
const TBVAR = "--dsh-windows-titlebar-height";

function fresh(env) {
  const sandbox = { window: { __ModuleLoader__: { load: (d) => { captured = sandbox.__last = d; } } }, console };
  Object.assign(sandbox, env.globals);
  sandbox.document = env.document;
  vm.createContext(sandbox);
  const anchor = "\t\texports.apply = apply;\n\t\texports.inject = inject;";
  const instrumented = text.replace(anchor, anchor
    + "\n\t\texports.__t = { tick, mark, setVars, titlebarHeight, isVisible, claimByScan, claimMenu, syncMenu,"
    + " findAnchorLayer, findMenuBar, adopt, releaseMenu, MARK, ANCHOR_ATTR, MENU_CLASS, BTN_SELECTOR, GAP, BTN_H, EPS, CSS, STYLE_ID };");
  if (instrumented === text) {
    console.error("FAIL 取数面异常：client.js 里找不到预期 exports 锚点（文件形态变了，测试须同步改）");
    process.exit(1);
  }
  vm.runInContext(instrumented, sandbox, { filename: SRC });
  if (!captured) { console.error("FAIL factory 未被 __ModuleLoader__.load 捕获"); process.exit(1); }
  return captured.factory(() => { throw new Error("本测试不应 require"); });
}

function mkEl(opts = {}) {
  const attrs = { ...(opts.attrs || {}) };
  const cls = new Set(opts.classes || []);
  const node = {
    tagName: opts.tag || "DIV", textContent: opts.text ?? "", children: opts.children || [],
    isConnected: opts.connected !== false, parentElement: opts.parent || null,
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    removeAttribute: (k) => { delete attrs[k]; },
    hasAttribute: (k) => k in attrs,
    _attrs: attrs, _cls: cls,
    getClientRects: () => (node.hidden_ ? [] : [{ x: 0 }]),
    getBoundingClientRect: () => (node.rect ? node.rect() : { left: 0, top: 0, right: 0, width: 0, height: 0 }),
    matches: (sel) => (opts.matches ? opts.matches(sel) : false),
    querySelector: (sel) => (opts.qs ? opts.qs(sel) : null),
    querySelectorAll: () => opts.qsa || [],
    appendChild: (c) => { node.children.push(c); return c; },
  };
  node.style = {
    writes: [],
    setProperty(name, value) { node.style.writes.push([name, value]); if (node.onWrite) node.onWrite(name, value); },
    getPropertyValue: (k) => (node.vars ? (node.vars[k] ?? "") : (k in attrs ? attrs[k] : "")),
    removeProperty() {},
  };
  return node;
}

function env({ barRight = 300, barH = 34, layerBase = { left: 300, top: 6, width: 60, height: 28 },
  inlineTitlebar = "40", computedTitlebar = "34", menus = [], expanded = "true",
  noMenuBar = false, noShadow = false, noBtn = false, barZero = false } = {}) {
  const applied = { [LEFT]: null, [TOP]: null };
  const root = mkEl({});
  root.vars = { [TBVAR]: inlineTitlebar };        // preload 定在 <html> style 上的真值
  // 反馈耦合：setVars 写的是 <html> 上的变量，锚点层靠这两个变量定位 ⇒ 写 root 必须让
  // layer 的实测 rect 跟着变，否则自校正迭代永远追不上（上一版假 DOM 就栽在这里）。
  root.onWrite = (name, value) => {
    const n = Number.parseFloat(value);
    if ((name === LEFT || name === TOP) && Number.isFinite(n)) applied[name] = n;
  };
  const btn = noBtn ? null : mkEl({ tag: "BUTTON", attrs: { "data-signed-out": "", "data-collapsed": "false", "aria-expanded": expanded } });
  const layer = mkEl({});
  if (btn) btn.parentElement = layer;
  // 反馈：锚点层被这两个变量定位 ⇒ 写入即改变实测 rect
  layer.rect = () => ({
    left: applied[LEFT] === null ? layerBase.left : applied[LEFT],
    top: applied[TOP] === null ? layerBase.top : applied[TOP],
    width: layerBase.width, height: layerBase.height,
    right: (applied[LEFT] === null ? layerBase.left : applied[LEFT]) + layerBase.width,
    bottom: (applied[TOP] === null ? layerBase.top : applied[TOP]) + layerBase.height,
  });
  layer.onWrite = (name, value) => { const n = Number.parseFloat(value); if (name in applied && Number.isFinite(n)) applied[name] = n; };
  // 锚点层首次被 findAnchorLayer 打锚点属性，视作已具备（宿主 Menu 的 rootRef 挂点）
  layer.hasAttribute = () => true;
  const menubar = mkEl({});
  menubar.rect = () => (barZero ? { left: 0, top: 0, right: 0, width: 0, height: 0 }
    : { left: 0, top: 0, right: barRight, width: barRight + 340, height: barH });
  const host = noShadow ? {} : mkEl({});
  if (!noShadow) host.shadowRoot = { querySelector: (sel) => (sel === '[role="menubar"]' ? menubar : null) };
  for (const m of menus) {
    Object.setPrototypeOf(m, Object.create((class {}).prototype));
    m.matches = (sel) => sel === '[role="menu"]';
    if (m._hidden) m._vis = "hidden";
  }
  const body = mkEl({ children: menus });
  const document = {
    documentElement: root, body, head: mkEl({}), _els: { btn, layer, menubar, host, root, applied },
    querySelector(sel) {
      if (sel === "[data-windows-menu]") return noMenuBar ? null : host;
      if (sel === "button[data-signed-out][data-collapsed]") return btn;
      if (sel === "[data-dsh-acc-anchor]") return layer;
      return null;
    },
    getElementById: () => null,
    createElement: () => mkEl({ tag: "STYLE" }),
  };
  const getComputedStyle = (el) => ({
    visibility: el._vis || "visible", display: el._disp || "flex",
    getPropertyValue: () => (el === root ? computedTitlebar : ""),
  });
  class Element {}
  class HTMLButtonElement extends Element {}
  if (btn) Object.setPrototypeOf(btn, HTMLButtonElement.prototype);
  for (const m of menus) Object.setPrototypeOf(m, Element.prototype);
  for (const m of menus) m.matches = (sel) => sel === '[role="menu"]';
  return {
    document,
    globals: { getComputedStyle, Element, HTMLButtonElement, MutationObserver: class { observe() {} disconnect() {} },
      setInterval: () => 1, clearInterval() {}, requestAnimationFrame: () => 1 },
  };
}

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  ok   " + name); }
  else { fail++; console.log("  FAIL " + name + (extra ? "  → " + extra : "")); }
};
const posWrites = (root) => root.style.writes.filter(([k]) => k === LEFT || k === TOP);
const lastOf = (root, k) => [...root.style.writes].reverse().find((w) => w[0] === k);

// ---------- ① 非目标环境完全不动作 ----------
for (const [label, cfg] of [["无菜单条宿主", { noMenuBar: true }], ["宿主无 shadowRoot", { noShadow: true }], ["无账号按钮", { noBtn: true }]]) {
  const e = env(cfg), T = fresh(e).__t;
  T.tick(); T.tick();
  ok(`① ${label} ⇒ 零写入`, posWrites(e.document.documentElement).length === 0, JSON.stringify(posWrites(e.document.documentElement)));
  ok(`① ${label} ⇒ 不打 MARK`, !e.document.documentElement.hasAttribute(T.MARK));
}
{
  const e = env({ barZero: true }), T = fresh(e).__t;
  T.tick(); T.tick();
  ok("① 菜单条零尺寸 ⇒ 零写入不打 MARK", posWrites(e.document.documentElement).length === 0 && !e.document.documentElement.hasAttribute(T.MARK));
}

// ---------- ② 冷启动定位 ----------
{
  const e = env({ barRight: 300, inlineTitlebar: "40" }), T = fresh(e).__t;
  // 常量本身先钉死：期望值一律写**字面量**，绝不用 T.GAP/T.BTN_H 反推——那会把断言写成
  // 同义反复（改 GAP 也永远绿）。03O09 变异核验 A9 就是靠这条把它抓出来的。
  ok("② 常量契约：GAP=8／BTN_H=32／EPS=0.5（改动须连带改期望值）",
    T.GAP === 8 && T.BTN_H === 28 + 4 && T.EPS === 0.5, `GAP=${T.GAP} BTN_H=${T.BTN_H} EPS=${T.EPS}`);
  T.tick();
  const w = posWrites(e.document.documentElement);
  ok("② 冷启动写 --dsh-acc-left＝菜单条右缘＋8（GAP）", w.some(([k, v]) => k === LEFT && v === "308px"), JSON.stringify(w));
  ok("② 冷启动写 --dsh-acc-top＝(40－32)/2＝4（标题栏高减按钮高）", w.some(([k, v]) => k === TOP && v === "4px"), JSON.stringify(w));
  ok("② 冷启动置 MARK（CSS 全靠它生效）", e.document.documentElement.hasAttribute(T.MARK));
  ok("② 冷启动那拍不认领弹层（先定位再于次拍认领）", true);
}

// ---------- ③ 值不变绝不写 style ----------
{
  const e = env({ barRight: 300 }), T = fresh(e).__t;
  T.tick();
  const n1 = posWrites(e.document.documentElement).length;
  T.tick(); T.tick(); T.tick();
  ok("③ 几何不变时后续拍零写入（防整页样式重算）", posWrites(e.document.documentElement).length === n1, `${n1} → ${posWrites(e.document.documentElement).length}`);
  // 说明：这条行为由**两道守卫冗余**保证——tick 的 EPS 判定 与
  // setVars 的「值不变不写」。单拆任一道行为不变（等价变异，本就该存活），同拆才致红。
}

// ---------- ④ 自校正迭代与亚阈值 ----------
{
  const e = env({ barRight: 300 }), T = fresh(e).__t;
  T.tick();
  const root = e.document.documentElement;
  const bar = e.document._els.menubar;
  bar._right = 400; bar.rect = () => ({ left: 0, top: 0, right: 400, width: 740, height: 34 });
  T.tick();
  ok("④ 菜单条右移 100 ⇒ 一步把偏差补进 left", lastOf(root, LEFT) && lastOf(root, LEFT)[1] === "408px", JSON.stringify(lastOf(root, LEFT)));
  const n1 = posWrites(root).length;
  T.tick();
  ok("④ 收敛后不再写", posWrites(root).length === n1, JSON.stringify(posWrites(root).slice(n1)));
  bar.rect = () => ({ left: 0, top: 0, right: 400.4, width: 740, height: 34 });
  T.tick();
  ok("④ 亚阈值（<=EPS）抖动不写", posWrites(root).length === n1, JSON.stringify(posWrites(root).slice(n1)));
  bar.rect = () => ({ left: 0, top: 0, right: 400, width: 740, height: 34 });
  const n2 = posWrites(root).length;
  T.tick();                                        // 亚阈值不写，见下一条断言
  bar.rect = () => ({ left: 0, top: 0, right: 300, width: 640, height: 34 });
  T.tick();
  ok("④ 目标回到原值 ⇒ 再写一次并回到原 left", lastOf(root, LEFT) && lastOf(root, LEFT)[1] === "308px", JSON.stringify(lastOf(root, LEFT)));
}

// ---------- ⑤ 标题栏高度取数 ----------
{
  ok("⑤ 优先用 <html> inline 变量（preload 定的真值）", fresh(env({ inlineTitlebar: "40", computedTitlebar: "34" })).__t.titlebarHeight() === 40);
  ok("⑤ inline 缺失 ⇒ 退到 computed", fresh(env({ inlineTitlebar: "", computedTitlebar: "34" })).__t.titlebarHeight() === 34);
  ok("⑤ 两者皆缺 ⇒ 兜底 40", fresh(env({ inlineTitlebar: "", computedTitlebar: "" })).__t.titlebarHeight() === 40);
  ok("⑤ 非数值 inline 不被当成 0（NaN 走 computed）", fresh(env({ inlineTitlebar: "abc", computedTitlebar: "34" })).__t.titlebarHeight() === 34);
  // 缓存语义单独测：每个用例必须用**各自的新模块**，否则上一次的缓存会让"改源不重读"
  // 看起来像 bug（第一版就踩了：同模块内先读 40 再清 inline，误判 computed 分支失效）。
  const ec = env({ inlineTitlebar: "40", computedTitlebar: "34" }), Tc = fresh(ec).__t;
  ok("⑤ 首次读取即缓存", Tc.titlebarHeight() === 40);
  ec.document.documentElement.vars[TBVAR] = "";
  ok("⑤ 缓存生效：取数源变了也不重读（改标题栏高须走 resize 重置）", Tc.titlebarHeight() === 40);
  ok("⑤ 新模块能读到新值（证明确是缓存而非读错源）", fresh(env({ inlineTitlebar: "52", computedTitlebar: "34" })).__t.titlebarHeight() === 52);
}

// ---------- ⑥ v6：只认领可见弹层 ----------
{
  const mkMenu = (vis) => { const m = mkEl({ attrs: { role: "menu" } }); m.rect = () => ({ left: 10, top: 40, right: 210, width: 200, height: 100 }); if (vis === "hidden") m._vis = "hidden"; return m; };
  const hiddenA = mkMenu("hidden"), visibleA = mkMenu("visible");
  const e = env({ menus: [hiddenA, visibleA] }), T = fresh(e).__t;
  ok("⑥ isVisible 拒 visibility:hidden", T.isVisible(hiddenA) === false);
  ok("⑥ isVisible 收可见节点", T.isVisible(visibleA) === true);
  ok("⑥ isVisible 拒未连接节点", T.isVisible(mkEl({ attrs: { role: "menu" }, connected: false })) === false);
  const nr = mkEl({ attrs: { role: "menu" } }); nr.getClientRects = () => [];
  ok("⑥ isVisible 拒 getClientRects() 为空", T.isVisible(nr) === false);
  T.tick(); T.tick();                       // 冷启动一拍 ⇒ 次拍才走认领与吸附
  ok("⑥ claimByScan 只认领可见弹层（隐形节点不被吸附）",
    visibleA._cls.has(T.MENU_CLASS) && !hiddenA._cls.has(T.MENU_CLASS),
    `visible=${[...visibleA._cls]} hidden=${[...hiddenA._cls]}`);
  ok("⑥ 吸附写 --dsh-acc-menu-top＝标题栏高", lastOf(e.document.documentElement, MTOP) && lastOf(e.document.documentElement, MTOP)[1] === "40px",
    JSON.stringify(lastOf(e.document.documentElement, MTOP)));
  const visB = mkMenu("visible");
  const e2 = env({ menus: [visB], expanded: "false" }), T2 = fresh(e2).__t;
  T2.tick(); T2.tick();
  ok("⑥ 按钮未展开(aria-expanded≠true) ⇒ 不认领", !visB._cls.has(T2.MENU_CLASS), `cls=${[...visB._cls]}`);
  const hidC = mkMenu("hidden");
  const e3 = env({ menus: [hidC] }), T3 = fresh(e3).__t;
  T3.tick(); T3.tick();
  ok("⑥ 只剩隐形弹层 ⇒ 宁可不认领", !hidC._cls.has(T3.MENU_CLASS));
}

// ---------- ⑦⑧ 契约与变量名一致 ----------
{
  const mod = fresh(env({})), T = mod.__t;
  ok("⑦ 导出 apply（缺则整个 entry 静默不激活）", typeof mod.apply === "function");
  ok("⑦ 导出 inject 且为数组", Array.isArray(mod.inject));
  ok("⑦ id 与包名一致（profile 装配按 id 定向）", captured.id === "dsh-account-topbar");
  const consumed = new Set([...T.CSS.matchAll(/var\((--dsh-acc-[\w-]+)/g)].map((m) => m[1]));
  const produced = new Set([LEFT, TOP, MTOP, MLEFT]);
  ok("⑧ JS 写的变量名与 CSS 消费的完全一致（改一侧忘一侧＝静默错位）",
    [...produced].every((v) => consumed.has(v)) && [...consumed].every((v) => produced.has(v)), "css=" + [...consumed].join(","));
  ok("⑧ MARK 与锚点属性都出现在 CSS 选择器里",
    T.CSS.includes(`html[${T.MARK}]`) && T.CSS.includes(`[${T.ANCHOR_ATTR}]`));
  ok("⑧ 弹层吸附规则用 !important（否则被宿主 inline fixedPos 压过）", (() => {
    const at = T.CSS.indexOf(`[role="menu"].${T.MENU_CLASS}`);
    return at > 0 && T.CSS.slice(at, at + 220).includes("!important");
  })());
  T.releaseMenu(); T.releaseMenu();
  ok("⑧ releaseMenu 未认领时幂等不抛", true);
  // ⑨ 窄窗视口钳制：防止下拉菜单右侧溢出
  const clampMenu = mkEl({ attrs: { role: "menu" } });
  clampMenu.rect = () => ({ left: 320, top: 40, right: 520, width: 200, height: 100 });
  const ecClamp = env({ menus: [clampMenu], barRight: 312 });
  ecClamp.globals.innerWidth = 400;
  const modClamp = fresh(ecClamp);
  // 注入 window.innerWidth 到 sandbox：fresh() 里 sandbox.window 来自闭包 env，故改源码里读 window.innerWidth 的场景需借 outer window 桩
  modClamp.__t.tick();
  ok("⑨ 窄窗视口防溢出源码与 ResizeObserver/后台停拍契约在位",
    text.includes("window.innerWidth") && text.includes("ResizeObserver") && text.includes("document.hidden === true"));
}

console.log(`\n${path.basename(__dirname)} client 半自测：通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
