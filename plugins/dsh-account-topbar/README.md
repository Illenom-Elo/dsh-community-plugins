# dsh-account-topbar

把 DSH 桌面端**侧栏底部的账号按钮**（头像＋昵称）**移到顶部菜单条「应用／编辑」右侧**。

## 原理（为什么不搬 DOM 节点）

- 账号按钮＝`@deepseek-ai/dsh-client-ui-settings-account` 注册在 `settings.launcher` 槽的
  AccountMenu trigger（特征属性 `button[data-signed-out][data-collapsed]`），由 React 托管。
  物理搬移节点会破坏 React 的 root 容器事件委托与增删子节点（removeChild 抛错），故**不动节点**。
- Windows 桌面壳的「应用／编辑」菜单条＝`preload-app.cjs` 注入 body 的
  `div[data-windows-menu]`（**open shadow**，内含 `[role=menubar]`，`:host` 固定
  `top:0; left:var(--dsh-windows-menu-start,48px); height:var(--dsh-windows-titlebar-height)`）。
- 本插件浏览器半给按钮加 `position:fixed`，再用低频测量循环（1s＋resize）读菜单条右缘，
  把 `--dsh-acc-left/--dsh-acc-top` 写到 `<html>`，CSS 才生效（`html[data-dsh-acc-top]` 门控）。
- fixed 包含块若被祖先 `transform/backdrop-filter`（皮肤毛玻璃）劫持，测量自动换算回该祖先
  坐标系，位置依旧正确。
- 弹层（设置／退出登录菜单）由宿主 Menu 组件 portal 锚定到按钮实时 rect，跟随新位置。

## 生效条件与降级

- 仅 Windows 桌面壳生效；mac／纯网页端检测不到 `[data-windows-menu]` ⇒ 不加标记、按钮留在原处。
- 宿主升级导致按钮特征属性变化 ⇒ 同样静默不生效（不会把界面弄坏）。

## 安装与生效

```powershell
dsh plugin --profile desktop add "link:<仓库本地路径>/plugins/dsh-account-topbar"
```

`link:` 形态＝profile node_modules 里是指向本目录的 junction，改源码后**重启 DSH** 即生效
（ESM 缓存不随 toggle 清除，实测必须重启）。

## 文件

| 文件 | 作用 |
| --- | --- |
| `lib/client.js` | 全部逻辑（`window.__ModuleLoader__.load` 手写 bundle，无构建链） |
| `lib/index.js` | 宿主半空实现（只为 Loader 条目成立） |
| `cordis.patch.yml` | bundle 装配行 `id: account-topbar` |

## 已知边界

- 侧栏折叠态：按钮仍上顶部（圆形头像样式，label 由宿主逻辑隐藏）。
- 菜单条宽度随语言切换变化：≤1s 内由测量循环跟上。
- 若未来官方把账号入口自带到标题栏，直接 `dsh plugin --profile desktop remove dsh-account-topbar` 即可无痛退场。

> AI生成

## 自测（离线，无需浏览器）

```powershell
node plugins/dsh-account-topbar/account-topbar.test.cjs
```

39 条断言，覆盖八类**静默故障**：非目标环境必须完全不动作、冷启动几何（`left=菜单条右缘+8`、
`top=(标题栏高-32)/2`）、稳态零写入（防整页样式重算）、自校正迭代与 EPS 亚阈值、标题栏高度取数
优先级与缓存语义、**v6 只认领可见弹层**（宿主 portal 关闭后仍挂 body 的 `visibility:hidden` 态）、
宿主契约（`exports.apply`/`inject` 缺则 entry 静默不激活）、JS 写的 CSS 变量名与同源 `<style>`
消费的必须一致。手法＝桩 `__ModuleLoader__.load` 取 factory、内存里追加 `__t` 导出、**不改磁盘源**。

可证伪性核验（22 项变异体全符合预期；其中等效双守卫在同拆时红）。常量断言一律写字面量，不用导出的 `T.GAP`/`T.BTN_H` 反推——
行为不变故期望存活，同拆双守卫才应红）。常量断言一律写字面量，不用导出的 `T.GAP`/`T.BTN_H` 反推——
那会把断言写成同义反复（v2 的 A9 就是这么被自己抓出来的）。
