# dsh-schedule-batch

给 DSH 官方「自动化任务」页补一个**批量删除浮层**：进入官方任务页后，右下角出现
「批量管理」按钮；点开可按 全部／已开启／已结束 筛选、搜索、全选，并逐条调用官方
`remote.schedule.delete` 删除选中的任务（含已结束的一次性任务）。

批量处理就发生在官方「自动化任务」插件页上；本插件**不注册侧栏入口，也不另开 main 面板**。

## 为什么只做官方页浮层

`@deepseek-ai/dsh-client-ui-schedule` 是 profile 里的第三方包：

- 直接改它的字节，下次安装会被覆盖，也不随本仓库走；
- 官方页面没有多选，也没有可供插件挂载的行内插槽。

因此本插件只注册 `shell.overlay`，在 `activePanelId === 'schedules'` 时给官方页
右下角挂入口。全部数据读写走官方 remote service，**不复制官方页面、不碰宿主字节、
不另造任务存储**。

## 能做什么／不能做什么（官方服务的事实）

`dsh-schedule` 的 remote 面只有：

```
catalog / list / history / update / delete
```

- **批量删除**：本插件实现，逐条调用 `delete({ sessionId, id })`；失败／未找到的条目
  保留勾选并在回执里逐条列出。删除会移除任务行，并连同该任务的投递记录一起消失。
- **暂停／启动／重启**：**官方没有这三个接口**，inactive 任务的 `update` 会返回
  `schedule_ended`。本插件不提供假按钮；要重跑请回官方页「新建」。
- 没有任何批量「批准／执行」语义：删除就是删除，不代跑任务。

## 用法

1. 打开左侧栏「自动化任务」（官方页）；
2. 点右下角「批量管理」；
3. 用 全部／已开启／已结束 筛选或搜索框找到任务；
4. 勾选（或「全选已结束」「全选当前」），点「批量删除选中 N 个」；
5. 出现红色确认条后点「确认删除 N 个」才真删（8 秒内有效；点「取消」或改勾选即回臂）。

## 安装与生效

插件是 `link:` 形态（bundle patch＋host 空实现＋client 浮层）。新增 bundle 需要
DSH 换代（重启）才会被加载；之后只改 client 半时 `Ctrl+F5`／重开面板即可。

## 自测

```bash
node dsh-plugins/dsh-schedule-batch/schedule-batch.test.mjs
```

自测是源码级判据：只许调用官方 `catalog`／`delete`；不得出现 `schedule.update`、
`schedule.create`、自造 fetch 路由、`innerHTML`；**不得注册 `sidebar.panellist`／`main`**；
`shell.overlay` 注册与 `activePanelId === 'schedules'` 的页判定必须同时存在。
渲染与实机删除仍属人工点验面。

## 已知边界

- 浮层依赖官方页的 main panel id `schedules` 与 `ctx.layout.panelInfo` 的
  `activePanelId`；宿主若改名，浮层会静默不出现。
- 浮层不做分页；官方 `catalog()` 一次返回全部任务，本插件原样渲染。
- 浮层打开时 5s 一拍追官方目录；删除期间暂停轮询，删除完成后立刻重读。
