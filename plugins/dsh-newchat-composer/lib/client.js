window.__ModuleLoader__.load({
	id: "dsh-newchat-composer",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		/**
		 * dsh-newchat-composer client half — v3（CSS 兜底，主路径已挪到宿主半）。
		 *
		 * 修「新对话页中间的输入框是灰底」——底色应与聊天窗口一致。
		 *
		 * ── 真因（2026-10-06 订正 00O17 的归属；宿主包实测无此规则）────────────────
		 * 之前记作「宿主卡片 `div.RlGAzG_card` 自带 `::after{background:rgba(13,25,59,.22)}`」。
		 * 复核 0.2.0-rc.2 的 app.asar（12967 个文件，含全部 @deepseek-ai 包 2911 个 js/css）
		 * 对 `25,59`／`13,25,59`／`0d193b38` **零命中**；宿主 InputBar 的 CSS 模块里
		 * `.RlGAzG_card` 根本没有 `::after`（同文件只有 `.RlGAzG_cardWorkspaceTrigger:after`
		 * 的虚线框，无底色）。真正那一层的作者是**皮肤 maid-atelier**：
		 *   ~/.dsh/skins/maid-atelier/patches.css:1534-1536
		 *     [data-phase="hero"] [data-composer-card]:after { background: #0d193b38 }
		 *   `#0d193b38` ≡ rgba(13, 25, 59, 0.2196…) → CDP 读到的 rgba(13,25,59,.22) 就是它；
		 *   同文件 :1575-1586 提供那层伪元素的骨架（content:""、position:absolute、
		 *   inset:0 -.52% -2%、z-index:-1、background:inherit），:1431-1432 又给卡片
		 *   `isolation:isolate` ＋ `backdrop-filter: blur(8px) saturate(.88)`
		 *   ——层叠上下文正是这两条造的。
		 * ⇒ 聊天窗口干净不是「伪元素逃到卡片后面」，而是它那时 `background: inherit`
		 *   （＝卡片自身底色重绘一遍，不可见）；hero 态被换成 22% 深藏青才显出来。
		 *
		 * ── 修法 ─────────────────────────────────────────────────────────────────
		 * 让 hero 态回到与聊天窗口同一条路径：把该伪元素底色置 `inherit`
		 * （不是 transparent——连伪元素比卡片大出的那圈 `inset: 0 -.52% -2%` 也一并对齐）。
		 * 选择器用宿主 React 渲染的官方语义属性 `[data-phase="hero"]`＋`[data-composer-card]`，
		 * 另留 `[class*="composerStack"][class*="Hero"]` 兜底；**不依赖本插件写入的任何属性**。
		 *
		 * ── 为什么主路径在宿主半（v3 相对 v2）─────────────────────────────────────
		 * v2 全靠这里 append <style>：要等宿主交付首页 → shell 建模块系统 → 下载/物化
		 * 应用批次 combo → 逐个激活 entry（boot 页「Loading plugins…」那段）才落地。
		 * v3 由宿主半注册 `webserver/index-inject` 的 style 行，宿主交付首页时就写进
		 * `<head>`（桌面载体由 shell 的注入应用器在 `__DSH_BOOT_READY__` resolve 前
		 * append，而 boot `run()` 第一句就 await 该 deferred）⇒ 两态都早于应用挂载。
		 * 本半保留同一份规则作**兜底**（某载体若不渲染 style 行，界面仍能自愈）。
		 * 两半的规则正文必须逐字一致，由 newchat-composer.test.mjs 锁死。
		 *
		 * 自我设限：宿主改版若换掉这几个语义属性/后缀，选择器即落空 ⇒ 规则不命中 ⇒
		 * 静默无副作用；若哪天宿主/皮肤自己修了，本规则要么落空、要么置 inherit 后与其
		 * 原本视觉**一致**（本就不可见的那层），两种情况都安全退化为无操作。
		 *
		 * 不动 React 托管的节点结构、不改宿主包与皮肤文件；改宿主/皮肤样式一律加 !important。
		 */

		const STYLE_ID = "dsh-newchat-composer-style";

		/** 与宿主半 lib/index.js 的 NEWCHAT_COMPOSER_STYLE 逐字一致（自测锁死）。 */
		const CSS =
			'[data-phase="hero"] [data-composer-card]::after,' +
			'[class*="composerStack"][class*="Hero"] [data-composer-card]::after' +
			'{background:inherit !important}';

		/** 精确那道选择器（宿主 React 渲染的官方语义属性），供诊断口回报。 */
		const HERO_CARD_AFTER =
			'[data-phase="hero"] [data-composer-card]::after';

		function ensureStyles() {
			if (document.getElementById(STYLE_ID) !== null) return;
			const style = document.createElement("style");
			style.id = STYLE_ID;
			style.textContent = CSS;
			(document.head ?? document.documentElement).appendChild(style);
		}

		function debug() {
			return {
				version: "v3",
				pureCss: true,
				hostInjectionRow: "webserver/index-inject",
				selector: HERO_CARD_AFTER,
				css: CSS,
				styleInjected: document.getElementById(STYLE_ID) !== null,
			};
		}

		const inject = [];

		function apply(_ctx) {
			try {
				// 先拆上一个实例再注入新样式：反序（HMR 重挂）会让旧 dispose 把刚注入的
				// <style> 一并删掉，导致「插件在跑、样式却没了」。
				if (typeof window.__dshNewchatComposerDispose === "function") window.__dshNewchatComposerDispose();

				ensureStyles();
				window.__dshNewchatComposerDebug = debug;

				// 无 MutationObserver、无心跳、无 JS 打标 —— 修复完全交给上面那条 CSS。
				window.__dshNewchatComposerDispose = () => {
					document.getElementById(STYLE_ID)?.remove();
				};
			} catch (error) {
				console.error("dsh-newchat-composer: client mount failed", error);
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
