# dsh-permission-colors

给 DSH 桌面端**权限模式选择器**按风险分级上色：**完全权限＝红、工作区内修改＝黄、仅可查看＝绿**。
作用面＝输入框左下角的盾牌触发器 ＋ 它展开的下拉三行；设置页的权限行触发器同源同色。

## 原理（为什么必须带一段 JS，纯 CSS 做不到）

- 下拉由 `@deepseek-ai/dsh-client-ui-primitives` 的 `Menu` 渲染，行内只有
  `role="menuitem"` ＋ CSS-module 哈希类名（`…_item` / `…_itemLabel` / `…_itemIcon` / `…_check`，
  每次构建哈希都变），**没有任何 preset 标记**；「哪一行是完全权限」只能靠行内文案判定。
- 触发器（`dsh-client-ui-permission-presets` 的 `PermissionSelect`）文案＝当前模式名，
  机器值（`read-only` / `workspace-write` / `danger-full-access`）只存在于 React 状态里，DOM 上看不到。
- 因此本插件只做一件事：**按文案把节点认领成 `data-dsh-perm`（菜单行）／`data-dsh-perm-trigger`（触发器）**，
  颜色全部交给同源 `<style>`。取色走主题 state token
  （`--dsw-alias-state-error-primary` / `-warn-primary` / `-success-primary`），
  深浅色与换肤自动跟随；token 缺失才退回内置 `#e5484d` / `#d98b17` / `#2f9e63`。
- 不动 React 托管的节点结构、不改宿主包、不加 `!important` 之外的强副作用；
  宿主改文案导致匹配不上时**静默不上色**（界面照旧，绝不误伤别的菜单）。

## 识别口径

| 机器值 | 中文文案 | 英文文案 |
| --- | --- | --- |
| `read-only` | 仅可查看 / 只读 | Read Only |
| `workspace-write` | 工作区内修改 | Workspace Write |
| `danger-full-access` | 完全权限 | Full Access |

「Auto／自动」不在表内 ⇒ 不着色（保持中性）。

## 性能口径

- `MutationObserver`（body subtree childList）只扫**本批新增节点**，合帧一次；
  流式输出期 DOM 变更极密，全量扫描会成热点，所以不放在观察器里。
- 全量 `sweep()`（认领 ＋ 摘残留标记）只在 1s 心跳里跑一次，作自愈兜底
  （HMR 重挂、宿主复用节点、弹层被回收后摘标记）。
- 弹层关闭/被回收后残留的 `data-dsh-perm` 会被心跳摘掉，不会带到下一次打开。

## 生效条件与降级

- 仅浏览器半生效（`platform: web`）；宿主半空实现，只为让 Loader 条目成立。
- 找不到权限选择器（宿主改版/换语言且文案不在表内）⇒ 不加任何属性，界面与未装插件时一致。

## 安装与生效

```powershell
dsh plugin --profile desktop add "link:<仓库本地路径>/plugins/dsh-permission-colors"
```

`link:` 形态＝profile `node_modules` 里是指向本目录的 junction，改源码后**重启 DSH** 即生效
（ESM 缓存不随 toggle 清除，实测必须重启）。

## 现场诊断

浏览器控制台：

```js
__dshPermissionColorsDebug()   // { styleInjected, rows:[{text,perm}], triggers:[{text,perm,className}] }
__dshPermissionColorsDispose() // 拆插件（摘标记 ＋ 删样式），用于验证「卸载即复原」
```

## 文件

| 文件 | 作用 |
| --- | --- |
| `lib/client.js` | 全部逻辑（`window.__ModuleLoader__.load` 手写 bundle，无构建链） |
| `lib/index.js` | 宿主半空实现（只为 Loader 条目成立） |
| `cordis.patch.yml` | bundle 装配行 `id: permission-colors` |

### 离线自测（不依赖浏览器）

```powershell
node plugins/dsh-permission-colors/permission-colors.test.cjs
```

35 条断言，钉三件事：① `PRESETS` 与同源 `<style>` 必须一一对应且三档取三个不同主题 token
（加了档没加 CSS＝那一档**永不上色**，只有机检能发现）；② 中英文案映射与「未登记项必返 null」
（识别不到就静默是本插件的安全边界）＋ `tagRow`/`tagTrigger` 的打标、改标、**摘残色**；
③ 宿主契约 `exports.apply`/`exports.inject`。可证伪核验同上（P1–P8 八例全部致红）。
