/**
 * dsh-account-topbar — 宿主半（空实现）。
 *
 * 全部行为在浏览器半（lib/client.js）：把侧栏底部账号按钮（settings.launcher 的
 * AccountMenu trigger）用 CSS 固定定位重挂到 Windows 桌面壳顶部菜单条
 * （preload-app 注入的 [data-windows-menu] shadow 内 [role=menubar]）右侧。
 * 宿主半只为让 Loader 条目成立，不挂任何钩子。
 */

export const name = "account-topbar";

/** @param {import("@deepseek-ai/cordis").Context} _ctx - cordis plugin context. */
export function apply(_ctx) {
  // 浏览器半自带全部逻辑；宿主侧无事可做。
}
