# dsh-newchat-composer

> **说明**：修 DSH 桌面端新对话页输入框背景发灰的问题；如仅使用皮肤自带透明/继承补丁，也可按需单独启用本插件作为通用护栏。
>
> 安装命令示例：
> `dsh plugin --profile desktop add "link:<仓库本地路径>/plugins/dsh-newchat-composer"`
> → 重启 DSH（宿主半走 ESM 缓存，Ctrl+F5 不重载）。两处规则等价，同时启用不冲突。

修 DSH 桌面端**新对话页中间的输入框发灰**——底色与聊天窗口对齐。

## 现象

新对话（空会话）页的输入框整块呈灰蓝（实机取样 `rgb(174,178,193)`），而**已有对话**（聊天窗口）里同一个输入框是干净的近白（`rgb(225,230,240)`）。用户诉求：「颜色改成跟聊天窗口一致」。

## 真因（2026-10-06 订正；宿主包实测无此涂层，作者是皮肤）

00O17 曾把它记作「宿主卡片 `div.RlGAzG_card` 自带 `::after{background:rgba(13,25,59,.22)}`」。
复核 0.2.0-rc.2 的 `D:\DSH\resources\app.asar`（12967 个文件；`@deepseek-ai` 全量 2911 个 js+css）后订正：

| 检查 | 范围 | 结果 |
| --- | --- | --- |
| 涂层色值 | `^dsh/node_modules/@deepseek-ai/` 扫 `25,59` | **零命中** |
| 卡片伪元素 | `dsh-client-ui-conversation/lib/client.js` 的 InputBar CSS 模块 | `.RlGAzG_card{…position:relative}` **无 `::after`**；同文件只有 `.RlGAzG_cardWorkspaceTrigger:after`（虚线框，无底色） |
| 真作者 | `~/.dsh/skins/maid-atelier/patches.css:1534-1536` | `[data-phase="hero"] [data-composer-card]:after{background:#0d193b38}`；`#0d193b38` ≡ `rgba(13,25,59,.2196)` |

即：CDP 读到的 `rgba(13,25,59,.22)` 就是皮肤这条 `#0d193b38`。那层伪元素的骨架也在皮肤里
（`patches.css:1575-1586`：`content:""`／`position:absolute`／`inset:0 -.52% -2%`／`z-index:-1`／`background:inherit`），
层叠上下文则由同皮肤 `:1431-1432` 的 `isolation:isolate` ＋ `backdrop-filter: blur(8px) saturate(.88)` 造。

**机制上要更正一句**：聊天窗口干净**不是**「伪元素逃到卡片后面」——`isolation:isolate` 在聊天窗口同样存在，
层叠上下文里负 z-index 子层一律画在背景**之上**。差别只在底色：

| 状态 | 那条 `::after` 的底色 | 结果 |
| --- | --- | --- |
| 聊天窗口 | `background: inherit`（＝卡片自身底色重绘一遍） | 与卡片同色 ⇒ **不可见** |
| 新对话（hero） | 皮肤换成 `#0d193b38`（22% 深藏青） | 整块压暗 ⇒ 灰蓝 |

**判定性实验**（00O17 留档）：把卡片底色改成纯白仍渲染 `rgb(182,183,194)`、改成纯红渲染 `rgb(182,5,16)`
——红通道 255→182，说明卡片**之上**确有一层深色膜，与卡片自身底色无关。

## 修法

让 hero 态回到与聊天窗口**同一条**路径——把那条伪元素的底色置 `inherit`：

```css
[data-phase="hero"] [data-composer-card]::after,
[class*="composerStack"][class*="Hero"] [data-composer-card]::after { background: inherit !important; }
```

要点：

- 选择器①用宿主 **React 渲染的官方语义属性**（`data-phase` 来自 `ConversationMainPanel`，
  `data-composer-card` 来自 `InputBar`），比 `[class*="card"]` 精确——后者会连 `…_cardWorkspaceTrigger`
  一起命中；选择器②留类名语义后缀兜底（哈希前缀随版本变、后缀稳定）。
- 声明用 `inherit` 而非 `transparent`：与聊天窗口同款，连伪元素比卡片大出的那圈
  （`inset: 0 -.52% -2%`）也一并对齐。
- 不写任何 JS 打标属性 ⇒ 规则随元素解析即生效。

实测 `rgb(174,178,193)` → `rgb(219~239, 222~242, 231~252)`，与聊天窗口 `rgb(225,230,240)` 逐点差 ≤ 2/255。

## 生效时机：主路径在宿主半（v3）

| 半 | 通道 | 何时生效 |
| --- | --- | --- |
| **宿主半（主路径）** | `ctx.on("webserver/index-inject", table => table.push({ kind: "style", text: … }))` | 宿主的 `renderRow` 把该行渲染成 `<head>` 里的 `<style>`：**HTTP 载体**随 `webServer.renderIndex()` 写进交付的 index.html；**桌面载体**（`dsh-app://app/`＋IPC）由 shell 的注入应用器 `document.head.append(style)`，且必在 `__DSH_BOOT_READY__.resolve()` 之前——而 boot 的 `run()` 第一句就是 `await` 该 deferred ⇒ **两态都在应用挂载前**。不需要插件自己的 JS 先跑起来 |
| 浏览器半（兜底） | entry 激活时 append 同名 `<style>` | 万一某载体不渲染 style 行，界面仍能自愈（但要等到「Loading plugins…」那段结束） |

两半的规则正文必须**逐字一致**，由自测 `assert.equal(styleText, hostCss)` 锁死。
宿主半刻意**不**声明 `inject: ["webServer"]`（只订阅事件、不取服务属性）⇒ 无 webServer 的 profile
（如 headless）里本 entry 仍是 active 而非 pending。

## 生效面（自我设限）

- 命中面只限 `[data-phase="hero"]` 作用域内的输入卡；**聊天窗口那条路径不命中**（它本就该是 `inherit`）。
- 宿主改版换掉语义属性/后缀、或哪天宿主/皮肤自己修了 ⇒ 规则落空 ⇒ 静默不生效，界面回到原样；
  若只是把涂层改回 `inherit`，本规则置 `inherit` 后与其**原本视觉一致**（本就不可见的那层），同样安全退化。

## 安装与生效

```powershell
dsh plugin --profile desktop add "link:<仓库本地路径>/plugins/dsh-newchat-composer"
```

- profile 侧是 `link:` junction，改源码即生效；
- **宿主半改动需重启 DSH**（ESM 缓存，Ctrl+F5 不重载宿主插件）；只改浏览器半时 Ctrl+F5 即可。

## 现场诊断

```js
__dshNewchatComposerDebug()   // { version:'v3', pureCss, hostInjectionRow, selector, css, styleInjected }
__dshNewchatComposerDispose() // 拆浏览器半的兜底样式（验证「卸载即复原」）
```

```js
// 宿主侧注入行是否在册（页面已在跑时可直接查交付的 <head>）
[...document.head.querySelectorAll('style')].some(s => s.textContent.includes('data-composer-card'))
```

## 自测

```powershell
node --check plugins/dsh-newchat-composer/lib/index.js
node --check plugins/dsh-newchat-composer/lib/client.js
node         plugins/dsh-newchat-composer/newchat-composer.test.mjs
```

9 项：宿主半注册 style 行／effect 拆解摘净／client 注册／apply 接线（样式单例＋debug＋dispose）／
**两半规则逐字一致**／零延迟不变量（宿主语义选择器＋无插件 JS 属性依赖＋仅 hero 作用域）／debug 契约／
重挂单例（先 dispose 再注入的顺序不变量）／dispose 收口。桩为内置最小 DOM ＋ 最小 cordis ctx，不依赖浏览器。

## 文件

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | 宿主半：注册 `webserver/index-inject` 的 `style` 行（导出规则正文常量） |
| `lib/client.js` | 浏览器半：同规则注入作兜底＋诊断口（`window.__ModuleLoader__.load` 手写 bundle，无构建链） |
| `cordis.patch.yml` | bundle 装配行 `id: newchat-composer` |
| `newchat-composer.test.mjs` | node 离线自测（含两半逐字一致断言） |

## 未采纳的另一条路（真因层）

真因在皮肤，所以还有一条「改皮肤」的路：在
`~/.dsh/skins/maid-atelier/custom-lightblue/lightblue-override.css` 追加
`[data-phase="hero"] [data-composer-card]:after{background:inherit}`，再跑 `apply_override.py`
与 `lex_check/selfcheck/cascade_check/audit_light_text`。**代价**：skin-center「校验完整性」会报该皮肤已修改，
点「修复」会从 dsh-market 重下原件、覆盖本地改造层（见该目录 README）。本插件走宿主注入行，
皮肤零改动，故不动它。

> AI生成
