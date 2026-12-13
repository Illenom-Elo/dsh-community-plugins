/**
 * dsh-schedule-batch — 宿主半（空实现）。
 *
 * 全部行为在浏览器半（lib/client.js）：在官方「自动化任务」页（main panel id=`schedules`）
 * 上挂一个批量管理浮层，勾选多个任务后逐条调用官方 remote.schedule.delete。
 * 不新增宿主路由、不复制官方页面、不改宿主包。
 */

export const name = 'schedule-batch';

/** @param {import('@deepseek-ai/cordis').Context} _ctx - cordis plugin context. */
export function apply(_ctx) {
  // 浏览器半自带全部逻辑；宿主侧无事可做。
}
