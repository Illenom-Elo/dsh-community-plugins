/**
 * dsh-permission-colors — 宿主半（空实现）。
 *
 * 全部行为在浏览器半（lib/client.js）：给权限模式选择器（下拉三行 ＋ 触发器
 * 盾牌按钮）按风险分级上色——完全权限＝红、工作区内修改＝黄、仅可查看＝绿。
 * 宿主半只为让 Loader 条目成立，不挂任何钩子、不读任何配置。
 */

export const name = "permission-colors";

/** @param {import("@deepseek-ai/cordis").Context} _ctx - cordis plugin context. */
export function apply(_ctx) {
	// 浏览器半自带全部逻辑；宿主侧无事可做。
}
