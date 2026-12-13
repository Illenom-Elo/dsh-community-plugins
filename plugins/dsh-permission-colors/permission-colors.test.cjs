// dsh-permission-colors 客户端半离线自测（2026-10-08 随 03O09 补测加入）。
//
// 跑法：node dsh-plugins/dsh-permission-colors/permission-colors.test.cjs
//
// 为什么必须测这三件事（都对应「静默失效」这一类，本仓已为此立过红线）：
//   ① PRESETS 与同源 <style> 必须一一对应：加了 preset 没加 CSS ＝ 那档**永不上色**，
//      加了 CSS 没加 PRESETS ＝ 死规则。两者都在字符串里，宿主不会报错，只能机检。
//   ② presetOf 的中英双文案与「未登记项必须返回 null」：识别不到就完全静默（界面照旧）
//      是本插件的安全边界；反过来**错配**会给非权限菜单行上色，所以前缀语义被显式钉住。
//   ③ 宿主契约：client 半必须同时导出 `apply` 与 `inject`（缺 `exports.apply` 时整个
//      entry 静默不激活＝装了但什么都没发生，见交接包硬提醒第 1 条）。
//
// 手法：桩 window.__ModuleLoader__.load 捕获 factory，在内存里给它追加 __t 导出后调用，
//      **不改磁盘上的 client.js**（同 dsh-collab-board/client-usage.test.cjs 口径）。
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.resolve(__dirname, "lib", "client.js");
const text = fs.readFileSync(SRC, "utf8");

let captured = null;
const sandbox = {
  window: {
    __ModuleLoader__: {
      load: (descriptor) => { captured = descriptor; },
    },
  },
  console,
  document: undefined, // 本测试只取纯逻辑与常量，不挂载
};
vm.createContext(sandbox);
const instrumented = text.replace(
  "\t\texports.apply = apply;\n\t\texports.inject = inject;",
  "\t\texports.apply = apply;\n\t\texports.inject = inject;\n"
  + "\t\texports.__t = { PRESETS, presetOf, rowText, tagRow, tagTrigger, scanSubtree, ATTR_ROW, ATTR_TRIGGER, ROW_SEL, STYLE_ID, CSS };",
);
if (instrumented === text) {
  console.error("FAIL 取数面异常：client.js 里没找到预期的 exports 锚点（文件形态变了，测试必须同步改）");
  process.exit(1);
}
vm.runInContext(instrumented, sandbox, { filename: SRC });
if (!captured) { console.error("FAIL factory 未被 __ModuleLoader__.load 捕获"); process.exit(1); }
const mod = captured.factory(() => { throw new Error("本测试不应 require 任何东西"); });
const T = mod.__t;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log("  ok   " + name); }
  else { fail++; console.log("  FAIL " + name + (extra ? "  → " + extra : "")); }
}

// ---------- ① PRESETS ↔ CSS 对应 ----------
const cssValues = new Set();
for (const m of T.CSS.matchAll(/data-dsh-perm(?:-trigger)?="([^"]+)"/g)) cssValues.add(m[1]);
ok("PRESETS 的三个 value 全在 CSS 里出现",
  T.PRESETS.every((p) => cssValues.has(p.value)),
  "css=" + [...cssValues].join(","));
ok("CSS 没有孤儿 preset（写了颜色但 PRESETS 认不出来）",
  [...cssValues].every((v) => T.PRESETS.some((p) => p.value === v)));
for (const value of ["read-only", "workspace-write", "danger-full-access"]) {
  const row = new RegExp('data-dsh-perm="' + value + '"').test(T.CSS);
  const trg = new RegExp('data-dsh-perm-trigger="' + value + '"').test(T.CSS);
  ok(`「${value}」同时有菜单行与触发器两条规则`, row && trg, `row=${row} trigger=${trg}`);
}
const tokenOf = (v) => (T.CSS.match(new RegExp('="' + v + '"\\]\\{--dsh-perm-c:var\\(--dsw-alias-state-(\\w+)-primary')) || [])[1];
const tokens = T.PRESETS.map((p) => tokenOf(p.value));
ok("三档取三个不同的主题 state token（同色＝分级失效）",
  new Set(tokens).size === 3, tokens.join(","));
ok("三档各带 fallback 色（宿主没定义 token 时仍可见）",
  T.PRESETS.every((p) => new RegExp('="' + p.value + '"\\][^{]*\\{[^}]*#').test(T.CSS)));

// ---------- ② presetOf 判定 ----------
const HOST_ZH = { "仅可查看": "read-only", "工作区内修改": "workspace-write", "完全权限": "danger-full-access" };
const HOST_EN = { "Read Only": "read-only", "Workspace Write": "workspace-write", "Full Access": "danger-full-access" };
for (const [label, want] of Object.entries({ ...HOST_ZH, ...HOST_EN, "只读": "read-only" })) {
  ok(`文案「${label}」→ ${want}`, T.presetOf(label) === want, "实得 " + T.presetOf(label));
}
ok("大小写与多余空白归一后仍命中", T.presetOf("  read   ONLY ") === "read-only", "实得 " + T.presetOf("  read   ONLY "));
for (const bad of ["Auto", "", "   ", "请求批准", "deny", "未知模式"]) {
  ok(`未登记文案「${bad}」返回 null（静默不上色）`, T.presetOf(bad) === null, "实得 " + T.presetOf(bad));
}
// 已知前缀语义：命中判断含 startsWith，所以「以登记文案开头」的更长短语会被认领。
// 这里把它钉成**显式断言**而不是放任：范围靠 ROW_SEL 限定在 [role=menu] 内的 menuitem，
// 若将来宿主把别的菜单也塞进同一容器，此断言会提醒扩面风险。
ok("前缀语义（当前行为，显式留档）", T.presetOf("只读模式说明") === "read-only", "实得 " + T.presetOf("只读模式说明"));

// ---------- ②b tagRow / tagTrigger 打标与摘标 ----------
function el({ text = "", attrs = {}, children = [], role, tag = "BUTTON", svg = false } = {}) {
  const store = { ...attrs };
  const node = {
    tagName: tag, textContent: text, children, isConnected: true,
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, contains: () => false },
    getAttribute: (k) => (k in store ? store[k] : null),
    setAttribute: (k, v) => { store[k] = v; },
    removeAttribute: (k) => { delete store[k]; },
    hasAttribute: (k) => k in store,
    querySelector: (sel) => (sel.includes("itemLabel")
      ? children.find((c) => c._label) || null
      : sel === "svg" ? (svg ? { _svg: true } : null) : null),
    querySelectorAll: () => children,
    matches: (sel) => sel === T.ROW_SEL,
  };
  if (role) { node.getAttribute = (k) => (k === "role" ? role : (k in store ? store[k] : null)); node._role = role; }
  return node;
}
const labelled = (text) => el({ text: "x" + text, children: [{ _label: true, textContent: text }] });

const rowA = labelled("完全权限");
T.tagRow(rowA);
ok("tagRow 给菜单行打 preset 标", rowA.getAttribute(T.ATTR_ROW) === "danger-full-access");
T.tagRow(rowA);
ok("tagRow 幂等（重复扫不重复写属性）", rowA.getAttribute(T.ATTR_ROW) === "danger-full-access");
rowA.children[0].textContent = "仅可查看";
T.tagRow(rowA);
ok("宿主改文案后 tagRow 改标为新 preset", rowA.getAttribute(T.ATTR_ROW) === "read-only");
const rowUnknown = labelled("Auto");
T.tagRow(rowUnknown);
ok("tagRow 对未登记文案不打标", rowUnknown.getAttribute(T.ATTR_ROW) === null);
const rowStale = labelled("Auto"); rowStale.setAttribute(T.ATTR_ROW, "read-only");
T.tagRow(rowStale);
ok("文案变未登记后 tagRow 摘标（不留残色）", rowStale.getAttribute(T.ATTR_ROW) === null);

const trig = el({ text: "工作区内修改", svg: true });
T.tagTrigger(trig);
ok("tagTrigger 给带图标的触发器打标", trig.getAttribute(T.ATTR_TRIGGER) === "workspace-write");
const trigCompact = el({ text: "", svg: true, attrs: { "aria-label": "访问模式，当前：完全权限" } });
T.tagTrigger(trigCompact);
ok("tagTrigger 紧凑图标模式下从 aria-label 识别当前模式并上色",
  trigCompact.getAttribute(T.ATTR_TRIGGER) === "danger-full-access");
const trigOtherAria = el({ text: "", svg: true, attrs: { "aria-label": "发送消息 · 工作区内修改" } });
T.tagTrigger(trigOtherAria);
ok("tagTrigger 对非权限上下文的 aria-label 不误上色", trigOtherAria.getAttribute(T.ATTR_TRIGGER) === null);
ok("完全权限触发器带柔和警戒底与内边框样式",
  /danger-full-access"\][^}]*box-shadow:inset/.test(T.CSS));
ok("切后台暂停 sweep 轮询", text.includes("document.hidden === true"));
const trigNoIcon = el({ text: "完全权限", svg: false });
T.tagTrigger(trigNoIcon);
ok("tagTrigger 不认领无图标按钮（避开普通文字按钮）", trigNoIcon.getAttribute(T.ATTR_TRIGGER) === null);
const menuitem = el({ text: "完全权限", svg: true, role: "menuitem" });
T.tagTrigger(menuitem);
ok("tagTrigger 跳过 role=menuitem（菜单行只由 tagRow 认领，避免双打）",
  menuitem.getAttribute(T.ATTR_TRIGGER) === null);

// ---------- ③ 宿主契约 ----------
ok("导出 apply（缺则整个 entry 静默不激活）", typeof mod.apply === "function");
ok("导出 inject 且为数组", Array.isArray(mod.inject));
ok("id 与包名一致（profile 装配按 id 定向）", captured.id === "dsh-permission-colors");
ok("工厂是双参形态 (require) => exports", typeof captured.factory === "function" && captured.factory.length >= 1);
ok("STYLE_ID 唯一且带包名前缀（防与宿主样式互撞）",
  T.STYLE_ID === "dsh-permission-colors-style");

console.log(`\n${path.basename(__dirname)} client 半自测：通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
