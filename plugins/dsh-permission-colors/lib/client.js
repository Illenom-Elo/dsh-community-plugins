window.__ModuleLoader__.load({
	id: "dsh-permission-colors",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		/**
		 * dsh-permission-colors client half — v1。
		 *
		 * 给「权限模式」选择器（输入框左下角的盾牌按钮，及其展开菜单）按风险
		 * 分级上色：完全权限＝红、工作区内修改＝黄、仅可查看＝绿。
		 *
		 * 实现口径（为什么必须带 JS，纯 CSS 做不到）：
		 * · 菜单由宿主 primitives 的 Menu 渲染，行内只有 role="menuitem"＋
		 *   哈希类名（css module，类名每次构建都变），**没有任何 preset 标记**，
		 *   所以「哪一行是完全权限」只能靠行内文案判定；
		 * · 触发器按钮同理：文案＝当前模式名（中英各一套），宿主把它放在
		 *   aria-label（"访问模式，当前：完全权限"）与可见 label 里。
		 * 本半只做一件事：把命中的节点打上 data-dsh-perm / data-dsh-perm-trigger，
		 * 颜色全部交给同源 <style>（CSS 变量取主题 state token，跟随深浅色）。
		 *
		 * 不动 React 托管的节点结构、不改宿主包；识别不到就完全静默（界面照旧）。
		 */

		const STYLE_ID = "dsh-permission-colors-style";
		const ATTR_ROW = "data-dsh-perm";
		const ATTR_TRIGGER = "data-dsh-perm-trigger";
		const ROW_SEL = '[role="menu"] button[role="menuitem"]';
		const SWEEP_MS = 3000;

		/**
		 * preset 机值 → 宿主文案（中/英，取自
		 * @deepseek-ai/dsh-client-ui-permission-presets 的 zh/en 字典）。
		 * 宿主若改文案，本半匹配不上即静默不上色，不会误伤别的菜单。
		 */
		const PRESETS = [
			{ value: "read-only", labels: ["仅可查看", "Read Only", "只读"] },
			{ value: "workspace-write", labels: ["工作区内修改", "Workspace Write"] },
			{ value: "danger-full-access", labels: ["完全权限", "Full Access"] }
		];

		/**
		 * 颜色：优先吃主题 state token（--dsw-alias-state-*），宿主换肤时随之
		 * 变化；token 缺失才退回内置色。selected 行另外给一层同色淡底。
		 */
		const CSS = `
button[${ATTR_ROW}]{--dsh-perm-tint:color-mix(in srgb,var(--dsh-perm-c) 15%,transparent)}
button[${ATTR_ROW}="read-only"]{--dsh-perm-c:var(--dsw-alias-state-success-primary,#2f9e63)}
button[${ATTR_ROW}="workspace-write"]{--dsh-perm-c:var(--dsw-alias-state-warn-primary,#d98b17)}
button[${ATTR_ROW}="danger-full-access"]{--dsh-perm-c:var(--dsw-alias-state-error-primary,#e5484d)}
button[${ATTR_TRIGGER}="read-only"]{--dsh-perm-c:var(--dsw-alias-state-success-primary,#2f9e63)}
button[${ATTR_TRIGGER}="workspace-write"]{--dsh-perm-c:var(--dsw-alias-state-warn-primary,#d98b17)}
button[${ATTR_TRIGGER}="danger-full-access"]{--dsh-perm-c:var(--dsw-alias-state-error-primary,#e5484d)}

/* 菜单行：文案＋图标＋选中勾 同色；hover/focus 给同色淡底 */
button[role="menuitem"][${ATTR_ROW}]{color:var(--dsh-perm-c) !important}
button[role="menuitem"][${ATTR_ROW}] [class*="itemLabel"],
button[role="menuitem"][${ATTR_ROW}] [class*="optionLabelText"],
button[role="menuitem"][${ATTR_ROW}] [class*="itemIcon"],
button[role="menuitem"][${ATTR_ROW}] [class*="check"]{color:var(--dsh-perm-c) !important}
button[role="menuitem"][${ATTR_ROW}]:is(:hover,:focus-visible):not(:disabled){
  background:var(--dsh-perm-tint) !important;
}

/* 触发器（输入框盾牌按钮／设置页权限行）：图标随当前模式色，文案只着色不加粗 */
button[${ATTR_TRIGGER}]{color:var(--dsh-perm-c) !important}
button[${ATTR_TRIGGER}] [class*="triggerIcon"],
button[${ATTR_TRIGGER}] [class*="triggerLabel"],
button[${ATTR_TRIGGER}] > svg{color:var(--dsh-perm-c) !important}
button[${ATTR_TRIGGER}]:is(:hover,:focus-visible):not(:disabled){
  background:color-mix(in srgb,var(--dsh-perm-c) 14%,transparent) !important;
}
/* 高危完全权限触发器增加淡红微边框胶囊警示，视觉更醒目且不破坏行高 */
button[${ATTR_TRIGGER}="danger-full-access"]{
  background:color-mix(in srgb,var(--dsh-perm-c) 10%,transparent) !important;
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsh-perm-c) 32%,transparent) !important;
  border-radius:6px;
}
`;

		function ensureStyles() {
			let style = document.getElementById(STYLE_ID);
			if (style === null) {
				style = document.createElement("style");
				style.id = STYLE_ID;
				(document.head ?? document.documentElement).appendChild(style);
			}
			if (style.textContent !== CSS) style.textContent = CSS;
		}

		/** 文案 → preset 机值；取不到（含 "Auto" 等未登记项）返回 null。 */
		function presetOf(text) {
			const value = text.replace(/\s+/g, " ").trim().toLowerCase();
			if (value === "") return null;
			for (const preset of PRESETS) {
				for (const label of preset.labels) {
					const needle = label.toLowerCase();
					if (value === needle || value.startsWith(needle)) return preset.value;
				}
			}
			return null;
		}

		/** 行文案取 itemLabel（避开快捷键尾巴）；宿主换类名则退回整行文案。 */
		function rowText(row) {
			const label = row.querySelector('[class*="itemLabel"]');
			return (label ?? row).textContent ?? "";
		}

		/** 菜单行：打标 / 摘标（弹层被宿主回收或文案变了都要摘）。 */
		function tagRow(row) {
			const value = presetOf(rowText(row));
			if (value === null) {
				if (row.hasAttribute(ATTR_ROW)) row.removeAttribute(ATTR_ROW);
				return;
			}
			if (row.getAttribute(ATTR_ROW) !== value) row.setAttribute(ATTR_ROW, value);
		}

		/** 从 aria-label / title 兜底识别触发器预设（兼容窄窗只显示盾牌图标、无可见文字的按钮）。 */
		const ACCESS_CONTEXT_RE = /(?:访问模式|权限|permission|access|mode)/i;
		function presetOfTrigger(button) {
			const direct = presetOf(button.textContent ?? "");
			if (direct !== null) return direct;
			for (const attr of ["aria-label", "title"]) {
				const raw = button.getAttribute(attr) ?? "";
				const norm = raw.replace(/\s+/g, " ").trim().toLowerCase();
				if (norm === "") continue;
				const exactOrPrefix = presetOf(norm);
				if (exactOrPrefix !== null) return exactOrPrefix;
				if (!ACCESS_CONTEXT_RE.test(raw)) continue;
				for (const preset of PRESETS) {
					for (const label of preset.labels) {
						if (norm.includes(label.toLowerCase())) return preset.value;
					}
				}
			}
			return null;
		}

		/** 触发器按钮：文案＝当前模式名（或紧凑模式 aria-label/title）；只认带图标的按钮，避开普通文字按钮。 */
		function tagTrigger(button) {
			if (button.getAttribute("role") === "menuitem") return; // 菜单行只由 tagRow 认领
			if (button.querySelector("svg") === null) {
				if (button.hasAttribute(ATTR_TRIGGER)) button.removeAttribute(ATTR_TRIGGER);
				return;
			}
			const value = presetOfTrigger(button);
			if (value === null) {
				if (button.hasAttribute(ATTR_TRIGGER)) button.removeAttribute(ATTR_TRIGGER);
				return;
			}
			if (button.getAttribute(ATTR_TRIGGER) !== value) button.setAttribute(ATTR_TRIGGER, value);
		}

		/** 增量：只查新进 DOM 的节点（菜单打开＝整块 portal 一次性插入）。 */
		function scanSubtree(node) {
			if (!(node instanceof Element)) return;
			if (node.matches(ROW_SEL)) tagRow(node);
			for (const row of node.querySelectorAll(ROW_SEL)) tagRow(row);
			if (node instanceof HTMLButtonElement) tagTrigger(node);
			for (const button of node.querySelectorAll("button")) tagTrigger(button);
		}

		/** 全量自愈：兜底 HMR 重挂、宿主复用节点、菜单关闭后残留摘标。 */
		function sweep() {
			for (const row of document.querySelectorAll(ROW_SEL)) tagRow(row);
			for (const button of document.querySelectorAll("button")) tagTrigger(button);
		}

		function debug() {
			const rows = [...document.querySelectorAll(ROW_SEL)].map((row) => ({
				text: rowText(row).trim(),
				perm: row.getAttribute(ATTR_ROW)
			}));
			const triggers = [...document.querySelectorAll(`[${ATTR_TRIGGER}]`)].map((button) => ({
				text: (button.textContent ?? "").trim(),
				perm: button.getAttribute(ATTR_TRIGGER),
				className: button.className
			}));
			return { version: "v1", styleInjected: document.getElementById(STYLE_ID) !== null, rows, triggers };
		}

		const inject = [];

		function apply(_ctx) {
			try {
				// 先拆上一个实例再干别的：apply 第二次跑（HMR 重挂）时，
				// 下面 ensureStyles() 注入的是**新** <style>，若此时才调旧 dispose，
				// 它的 document.getElementById(STYLE_ID)?.remove() 删掉的就是刚注入的那份
				// ⇒ 表现为「插件在跑、样式却没了」。样板＝dsh-newchat-composer/lib/client.js。
				if (typeof window.__dshPermissionColorsDispose === "function") window.__dshPermissionColorsDispose();

				ensureStyles();
				sweep();
				window.__dshPermissionColorsDebug = debug;

				// 增量为主（菜单/触发器都是新增节点）：只扫本批新进 DOM 的节点，
				// **不**连带全量扫描——对话流式输出时 DOM 变更极密，全量扫描会成热点。
				// 全量 sweep 只在 1s 心跳里跑，作自愈兜底（HMR 重挂/宿主复用节点）。
				let pending = false;
				const observer = new MutationObserver((records) => {
					if (pending) return;
					pending = true;
					queueMicrotask(() => {
						pending = false;
						for (const record of records) for (const node of record.addedNodes) scanSubtree(node);
					});
				});
				const attachBody = () => {
					if (!document.body) return null;
					observer.observe(document.body, { childList: true, subtree: true });
					return observer;
				};
				const live = attachBody();
				const bodyWaiter = live === null ? new MutationObserver(attachBody) : null;
				if (bodyWaiter !== null) bodyWaiter.observe(document.documentElement, { childList: true });
				const onVisible = () => {
					if (document.visibilityState === "visible") sweep();
				};
				if (typeof document.addEventListener === "function") {
					document.addEventListener("visibilitychange", onVisible);
				}
				const timer = setInterval(() => {
					if (document.hidden === true) return;
					sweep();
				}, SWEEP_MS);

				window.__dshPermissionColorsDispose = () => {
					clearInterval(timer);
					if (typeof document.removeEventListener === "function") {
						document.removeEventListener("visibilitychange", onVisible);
					}
					live?.disconnect();
					bodyWaiter?.disconnect();
					for (const node of document.querySelectorAll(`[${ATTR_ROW}],[${ATTR_TRIGGER}]`)) {
						node.removeAttribute(ATTR_ROW);
						node.removeAttribute(ATTR_TRIGGER);
					}
					document.getElementById(STYLE_ID)?.remove();
				};
			} catch (error) {
				console.error("dsh-permission-colors: client mount failed", error);
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
