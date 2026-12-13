window.__ModuleLoader__.load({
	id: "dsh-account-topbar",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		/**
		 * dsh-account-topbar client half — v10（账号按钮透明底）。
		 *
		 * 把侧栏底部的账号按钮（头像＋昵称）连根挪到顶部菜单条
		 * 「应用／编辑」右侧，弹层跟随并吸附贴边。
		 *
		 * 版本史（诊断探针 layout-shift／long-animation-frame 见 git d70f29a、
		 * f89c257，需要时回滚恢复）：
		 * · v3 固定宿主 Menu 的 rootRef 锚点层（而非按钮本体）⇒ 弹层跟随；
		 * · v4 自校正迭代定位＋弹层吸附（贴标题栏下缘、左缘对齐入口）；
		 * · v5 bodyObserver 惰性挂载（apply 可能早于 document.body 存在）＋认领自愈；
		 * · v6 认领只认可见弹层（宿主 portal 弹层关闭后仍挂 body visibility:hidden）；
		 * · v7/v8 临时诊断徽标（layout-shift＋loaf 探针），闪烁根因锁定为皮肤
		 *   大面积 backdrop-filter（修复在 ~/.dsh/skins/maid-atelier/patches.css
		 *   本地层＋skin-center-active.json，见变更日志），徽标使命完成已拆。
		 *
		 * 定位＝自校正迭代：目标矩形＝菜单条右缘＋GAP、标题栏内垂直居中；
		 * 每拍量锚点层实际 rect，把偏差补进 --dsh-acc-left/--dsh-acc-top，
		 * fixed 包含块被祖先 transform/filter/backdrop-filter 劫持也能收敛；
		 * 值不变绝不写 style（避免整页样式失效重算）。
		 *
		 * 目标环境＝Windows 桌面壳（preload-app 注入 [data-windows-menu]，
		 * open shadow，内含 [role=menubar]）。检测不到菜单条或按钮 ⇒ 完全
		 * 不动作，按钮留在原处。
		 */

		const STYLE_ID = "dsh-account-topbar-style";
		const MARK = "data-dsh-acc-top";
		const ANCHOR_ATTR = "data-dsh-acc-anchor";
		const MENU_CLASS = "dsh-acc-menu";
		const BTN_SELECTOR = "button[data-signed-out][data-collapsed]";
		const GAP = 8; // 菜单条右缘与入口之间的间距（px）
		const BTN_H = 32; // 顶部呈现高度（px），与菜单按钮 28px 同排居中
		const EPS = 0.5; // 收敛阈值（px）
		const POLL_MS = 1500; // 安全网节拍（主力改由 ResizeObserver + resize + visibilitychange 驱动）

		const CSS = `
html[${MARK}] [${ANCHOR_ATTR}]{
  position:fixed !important;
  top:var(--dsh-acc-top,4px) !important;
  left:var(--dsh-acc-left,150px) !important;
  width:auto !important;
  min-width:${BTN_H + 4}px;
  max-width:280px;
  height:${BTN_H}px !important;
  z-index:1150;
  display:flex !important;
  align-items:center;
  -webkit-app-region:no-drag;
}
html[${MARK}] [${ANCHOR_ATTR}] > button{
  width:auto !important;
  height:${BTN_H}px !important;
  padding:0 10px !important;
  border-radius:6px !important;
  gap:6px !important;
  font-size:14px;
  line-height:22px;
  color:var(--dsw-alias-label-secondary);
  /* v10 透明底：不铺色、不描边、不投影，直接透出下层（标题栏/壁纸）。
     必须带 !important：宿主/皮肤的按钮底色优先级可能更高，且本<style>注入
     时刻不一定晚于它们。 */
  background:transparent !important;
  background-image:none !important;
  border-color:transparent !important;
  box-shadow:none !important;
}
html[${MARK}] [${ANCHOR_ATTR}] > button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
html[${MARK}] [${ANCHOR_ATTR}] > button[data-collapsed="true"]{padding:0 6px !important}
/* 弹层吸附＝贴标题栏下缘、左缘对齐账号入口（宿主 place() 对 side:"top" 越界
   只夹到 MARGIN=12，会浮在按钮身上；这里用 !important 覆盖其 inline fixedPos）。 */
html[${MARK}] [role="menu"].${MENU_CLASS}{
  top:var(--dsh-acc-menu-top,40px) !important;
  left:var(--dsh-acc-menu-left,150px) !important;
}
`;

		function ensureStyles() {
			let style = document.getElementById(STYLE_ID);
			if (!style) {
				style = document.createElement("style");
				style.id = STYLE_ID;
				document.head.appendChild(style);
			}
			if (style.textContent !== CSS) style.textContent = CSS;
		}

		/** 账号入口＝trigger 按钮；锚点层＝其 parentElement（宿主 Menu 的 rootRef 挂点）。 */
		function findAnchorLayer() {
			const btn = document.querySelector(BTN_SELECTOR);
			if (!btn || !btn.parentElement) return null;
			const layer = btn.parentElement;
			if (!layer.hasAttribute(ANCHOR_ATTR)) layer.setAttribute(ANCHOR_ATTR, "");
			return layer;
		}

		/** 顶部菜单条（preload-app 的 open shadow 内 [role=menubar]）；拿不到 ⇒ 非目标环境。 */
		function findMenuBar() {
			const host = document.querySelector("[data-windows-menu]");
			if (!host || !host.shadowRoot) return null;
			return host.shadowRoot.querySelector('[role="menubar"]');
		}

		// 当前 CSS 变量值（缓存：值不变绝不写 style，避免无谓的整页样式失效）。
		let curLeft = null;
		let curTop = null;
		let marked = false;
		let titlebarHCache = 0;
		// 账号弹层（portal 进 body 的 [role=menu]）：打开时被认领、逐拍跟随。
		let menuEl = null;
		let menuTop = null;
		let menuLeft = null;

		function mark(on) {
			if (on === marked) return;
			marked = on;
			if (on) document.documentElement.setAttribute(MARK, "");
			else document.documentElement.removeAttribute(MARK);
		}

		function setVars(left, top) {
			const root = document.documentElement;
			if (curLeft !== left) { curLeft = left; root.style.setProperty("--dsh-acc-left", `${left}px`); }
			if (curTop !== top) { curTop = top; root.style.setProperty("--dsh-acc-top", `${top}px`); }
		}

		function titlebarHeight() {
			// 该变量由 preload 定在 <html> 的 style 上；只在缓存缺失时读一次。
			if (titlebarHCache > 0) return titlebarHCache;
			const inline = Number.parseFloat(document.documentElement.style.getPropertyValue("--dsh-windows-titlebar-height"));
			if (Number.isFinite(inline) && inline > 0) { titlebarHCache = inline; return inline; }
			const computed = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dsh-windows-titlebar-height"));
			if (Number.isFinite(computed) && computed > 0) { titlebarHCache = computed; return computed; }
			return 40;
		}

		function tick() {
			const layer = findAnchorLayer();
			const bar = findMenuBar();
			if (!layer || !bar) {
				mark(false);
				curLeft = null;
				curTop = null;
				return;
			}
			const barRect = bar.getBoundingClientRect();
			if (barRect.width === 0 && barRect.height === 0) { mark(false); return; }
			const targetX = Math.round(barRect.right + GAP);
			const targetY = Math.round((titlebarHeight() - BTN_H) / 2);
			if (curLeft === null || curTop === null) {
				// 冷启动：先按视口坐标给初值（fixed 未被劫持＝一步到位；被劫持＝下一拍起迭代收敛）。
				setVars(targetX, targetY);
				mark(true);
				return;
			}
			const rect = layer.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) { mark(false); return; }
			mark(true);
			const dx = targetX - Math.round(rect.left);
			const dy = targetY - Math.round(rect.top);
			if (Math.abs(dx) > EPS || Math.abs(dy) > EPS) {
				setVars(curLeft + dx, curTop + dy);
			}
			// 认领自愈：已认领但转隐藏/移除 ⇒ 释放（下次打开重新认领）；按钮展开且无认领 ⇒ 扫可见弹层。
			if (menuEl !== null && (!menuEl.isConnected || !isVisible(menuEl))) releaseMenu();
			if (menuEl === null) claimByScan();
			syncMenu(rect);
		}

		/** 认领＝打吸附类并记引用。 */
		function adopt(menu) {
			menuEl = menu;
			menuEl.classList.add(MENU_CLASS);
			menuTop = null;
			menuLeft = null;
		}

		/** 释放认领＝摘类并清引用（弹层关闭/被宿主回收时）。 */
		function releaseMenu() {
			if (menuEl !== null && menuEl.isConnected) menuEl.classList.remove(MENU_CLASS);
			menuEl = null;
			menuTop = null;
			menuLeft = null;
		}

		/**
		 * v6 关键：宿主 Menu 的 portal 弹层关闭后仍挂在 body（visibility:hidden
		 * 的 MEASURE_STYLE 态），运行中 body 里可能有多个 [role=menu]——认领
		 * 只认**可见**的那个，否则吸附落在隐形元素上、真弹层没人管。
		 */
		function isVisible(el) {
			if (!el.isConnected || el.getClientRects().length === 0) return false;
			const cs = getComputedStyle(el);
			return cs.visibility === "visible" && cs.display !== "none";
		}

		function claimByScan() {
			const btn = document.querySelector(BTN_SELECTOR);
			if (!btn || btn.getAttribute("aria-expanded") !== "true" || !document.body) return;
			let found = null;
			for (const child of document.body.children) {
				if (child.matches('[role="menu"]') && !child.classList.contains(MENU_CLASS) && isVisible(child)) {
					found = child; // 取最后一个可见者（同一时刻只会有一个菜单在开）
				}
			}
			if (found !== null) adopt(found);
		}

		/** 弹层吸附：顶边贴标题栏下缘、左边对齐账号入口，并在窄窗下钳制于视口安全边距内防右侧截断。 */
		function syncMenu(layerRect) {
			if (menuEl !== null && !menuEl.isConnected) menuEl = null;
			if (menuEl === null) return;
			const top = Math.round(titlebarHeight());
			let left = Math.round(layerRect.left);
			if (typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
				const measuredW = Number(menuEl.getBoundingClientRect?.().width);
				const menuW = Number.isFinite(measuredW) && measuredW > 0 ? measuredW : 220;
				const maxLeft = Math.max(8, Math.round(window.innerWidth - menuW - 8));
				left = Math.min(Math.max(8, left), maxLeft);
			}
			const root = document.documentElement;
			if (menuTop !== top) { menuTop = top; root.style.setProperty("--dsh-acc-menu-top", `${top}px`); }
			if (menuLeft !== left) { menuLeft = left; root.style.setProperty("--dsh-acc-menu-left", `${left}px`); }
			if (!menuEl.classList.contains(MENU_CLASS)) menuEl.classList.add(MENU_CLASS);
		}

		/** 弹层出现即认领（账号按钮展开态＋弹层可见才认领）；observer 快路径，失败也有 tick 自愈兜底。 */
		function claimMenu(node) {
			const btn = document.querySelector(BTN_SELECTOR);
			if (!btn || btn.getAttribute("aria-expanded") !== "true") return;
			const menu = node instanceof Element
				? (node.matches('[role="menu"]') ? node : node.querySelector('[role="menu"]'))
				: null;
			if (menu && !menu.classList.contains(MENU_CLASS) && isVisible(menu)) adopt(menu);
		}

		const inject = [];

		/** 现场诊断（若能开控制台）：`__dshAccountTopbarDebug()`。 */
		function debug() {
			const layer = document.querySelector(`[${ANCHOR_ATTR}]`);
			const btn = document.querySelector(BTN_SELECTOR);
			const bar = findMenuBar();
			return {
				version: "v10-transparent",
				styleInjected: Boolean(document.getElementById(STYLE_ID)),
				marked, curLeft, curTop,
				menuClaimed: Boolean(menuEl && menuEl.isConnected),
				menuTop, menuLeft,
				buttonFound: Boolean(btn),
				layerFound: Boolean(layer),
				layerTag: layer?.tagName,
				layerClass: layer?.className,
				menuBarFound: Boolean(bar),
				layerRect: layer ? layer.getBoundingClientRect().toJSON() : null,
				barRect: bar ? bar.getBoundingClientRect().toJSON() : null,
			};
		}

		function apply(_ctx) {
			try {
				// 先拆上一个实例再干别的：apply 第二次跑（HMR 重挂）时，
				// 下面 ensureStyles() 注入的是**新** <style>，若此时才调旧 dispose，
				// 它的 document.getElementById(STYLE_ID)?.remove() 删掉的就是刚注入的那份
				// ⇒ 表现为「插件在跑、样式却没了」。样板＝dsh-newchat-composer/lib/client.js。
				if (typeof window.__dshAccountTopbarDispose === "function") window.__dshAccountTopbarDispose();

				ensureStyles();
				tick();
				window.__dshAccountTopbarDebug = debug;
				// 事件驱动为主（resize／ResizeObserver／语言切换／visibilitychange），后台暂停轮询，仅保留 1500ms 安全网。
				const timer = setInterval(() => {
					if (document.hidden === true) return;
					tick();
				}, POLL_MS);
				const onResize = () => { curLeft = null; curTop = null; titlebarHCache = 0; tick(); };
				window.addEventListener("resize", onResize);
				const onVisible = () => {
					if (document.visibilityState === "visible") tick();
				};
				if (typeof document.addEventListener === "function") {
					document.addEventListener("visibilitychange", onVisible);
				}
				const bar = findMenuBar();
				const barResizeObserver = bar && typeof ResizeObserver === "function"
					? new ResizeObserver(() => { tick(); })
					: null;
				if (barResizeObserver && bar) barResizeObserver.observe(bar);
				// 语言切换会改「应用／编辑」按钮宽度⇒菜单条右缘移动；用属性变化触发重定位。
				const langObserver = new MutationObserver(() => { curLeft = null; curTop = null; titlebarHCache = 0; tick(); });
				langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
				let cleanupBody = null;
				const attachBody = () => {
					if (!document.body || cleanupBody !== null) return;
					const bodyObserver = new MutationObserver((records) => {
						for (const record of records) {
							for (const node of record.addedNodes) claimMenu(node);
						}
					});
					bodyObserver.observe(document.body, { childList: true });
					cleanupBody = () => bodyObserver.disconnect();
					claimByScan(); // 挂载前已打开的弹层立即认领
				};
				attachBody();
				// v5 关键：apply 可能跑在 document.body 存在之前——惰性挂，不再裸 observe。
				const bodyWaiter = document.body ? null : new MutationObserver(attachBody);
				if (bodyWaiter !== null) bodyWaiter.observe(document.documentElement, { childList: true });
				window.__dshAccountTopbarDispose = () => {
					clearInterval(timer);
					window.removeEventListener("resize", onResize);
					if (typeof document.removeEventListener === "function") {
						document.removeEventListener("visibilitychange", onVisible);
					}
					barResizeObserver?.disconnect();
					langObserver.disconnect();
					bodyWaiter?.disconnect();
					cleanupBody?.();
					document.getElementById(STYLE_ID)?.remove();
					document.documentElement.removeAttribute(MARK);
					document.querySelector(`[${ANCHOR_ATTR}]`)?.removeAttribute(ANCHOR_ATTR);
					if (menuEl?.isConnected) menuEl.classList.remove(MENU_CLASS);
					menuEl = null;
				};
			} catch (error) {
				console.error("dsh-account-topbar: client mount failed", error);
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
