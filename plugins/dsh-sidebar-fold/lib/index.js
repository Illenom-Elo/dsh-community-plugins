/**
 * dsh-sidebar-fold — 宿主半（空实现）。
 *
 * 全部行为在浏览器半（lib/client.js）：往官方 `sidebar.footer.action` 插槽注册一个
 * 「折叠侧栏／展开侧栏」按钮，调用 ctx.layout.toggleSidebar()。
 * 与 Mod+B、标题栏图标走同一条布局动作链，不自己改 DOM／不另存折叠状态。
 */

export const name = 'sidebar-fold';

/** @param {import('@deepseek-ai/cordis').Context} _ctx - cordis plugin context. */
export function apply(_ctx) {
  // 浏览器半自带全部逻辑；宿主侧无事可做。
}
