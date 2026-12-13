/**
 * dsh-newchat-composer — 宿主半：把修复规则作为 index.html 注入行交付（v3）。
 *
 * v3 相对 v2 的关键改进＝**规则在首帧之前就已经在文档里**，不再依赖浏览器半的
 * apply 时机：
 * · v2 只由浏览器半在 entry 激活时 append 一个 <style>。那条路径要等宿主交付首页 →
 *   shell 建立模块系统 → 下载/物化应用批次 combo → 逐个激活 entry（即 boot 页上
 *   「Loading plugins…」那段）才落地；
 * · v3 走宿主 Service 的正规出口 `webserver/index-inject`（事件，`@deepseek-ai/dsh-host-webserver`
 *   renderRow 的 `case "style"`）。两个载体都**早于应用挂载**：
 *     - HTTP 载体：frontend-static → `webServer.renderIndex()` 把该行直接写进它交付的
 *       index.html `<head>`（解析期即生效）；
 *     - 桌面载体（`dsh-app://app/`＋IPC）：宿主 boot 时把 `collectIndexInjections()`
 *       随 ready 消息交给 Electron，shell 的注入应用器 `hM` 有 `case "style"`：
 *       `document.head.append(style)`；而 web boot 的 `run()` 第一句就是
 *       `await globalThis.__DSH_BOOT_READY__?.promise`，该 deferred 在注入全部应用完
 *       才 resolve ⇒ 应用挂载前样式一定已在册。
 *   两处都不需要插件自己的 JS 先跑起来。
 *
 * 载体与规则正文＝本插件浏览器半 `lib/client.js` 里的同名常量（两半必须**逐字一致**，
 * 由 `newchat-composer.test.mjs` 锁死）。浏览器半保留同样的注入作**兜底**：万一某载体
 * 不渲染 style 行，界面至少仍能自我修复，只是可能要等到 entry 激活。
 *
 * 不声明 `inject: ["webServer"]`：只订阅事件、不取服务属性，这样在无 webServer 的
 * profile（如 headless）里本 entry 仍是 active 而不是 pending。
 */

export const name = "newchat-composer";

/**
 * 修复规则（纯 CSS，无 JS 打标）。
 *
 * 口径＝让新对话（hero）态卡片 `::after` 与聊天窗口**逐像素一致**：聊天窗口那条
 * `[data-composer-card]:after` 的底色是 `background: inherit`（＝卡片自身底色，
 * 重绘一遍不可见），hero 态被额外涂了一层深藏青（皮肤 maid-atelier
 * `patches.css` 的 `[data-phase="hero"] [data-composer-card]:after{background:#0d193b38}`，
 * `#0d193b38` ≡ `rgba(13,25,59,.22)`）⇒ 因为卡片自带 `isolation:isolate`／
 * `backdrop-filter` 生成层叠上下文，`z-index:-1` 的伪元素被关在卡片内部、压在卡片浅色
 * 底色之上，整块输入框（含小盾牌按钮）被压成灰蓝。
 * 置 `inherit` 后 hero 态回到与聊天窗口同一条路径，逐像素对齐；不写 `transparent`
 * 是为了连伪元素比卡片大出的那圈（`inset: 0 -.52% -2%`）也与聊天窗口一致。
 *
 * 选择器两道：① `[data-phase="hero"] [data-composer-card]`＝宿主 React 渲染的官方
 * 语义属性（`dsh-client-ui-conversation` 的 ConversationMainPanel／InputBar），精确；
 * ② `[class*="composerStack"][class*="Hero"] [data-composer-card]`＝宿主类名语义后缀
 * 兜底（哈希前缀随版本变、后缀稳定）。两者都**不依赖本插件 JS 写入的任何属性**。
 *
 * 自我设限：宿主改版换掉语义属性／后缀，或官方自己修了这个层叠上下文问题，本规则
 * 即落空／置 inherit 后与原视觉一致（本就该是不可见的那层），两种情况都安全退化。
 */
export const NEWCHAT_COMPOSER_STYLE =
	'[data-phase="hero"] [data-composer-card]::after,' +
	'[class*="composerStack"][class*="Hero"] [data-composer-card]::after' +
	'{background:inherit !important}';

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx - cordis plugin context.
 */
export function apply(ctx) {
	ctx.effect(() => {
		const dispose = ctx.on("webserver/index-inject", (table) => {
			table.push({ kind: "style", text: NEWCHAT_COMPOSER_STYLE });
		});
		return () => {
			dispose();
		};
	}, "newchat-composer: index style row");
}
