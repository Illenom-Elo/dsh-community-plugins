# dsh-sidebar-fold

只折叠 DSH 侧栏里的**全局面板列表**（插件／自动化任务／任务看板／归档对话／VS Code 网页／决策&对话
那一列），不折叠整栏，也不动新建会话、工作区、设置与底部区域。

- 在官方 `nav.panelList` 前插一行极简表头：左「面板」，右侧 chevron 按钮；
- 点击只给这段 nav 打 `data-dsf-panels-folded`，列表收起、表头与按钮留在原位；
- 再点展开，`aria-expanded` 同步；
- 整栏折叠仍走官方 `Mod+B`／标题栏图标，本插件不接管。

## 实现口径

官方 sidebar 包没有分区折叠插槽，本插件做的是**局部 DOM 补丁**：

1. `document.querySelector('nav[class*="panelList"]')` 找到官方面板列表；
2. 在其前插入 `.dsf-panels-head`（不包住、不复制官方行）；
3. 折叠＝只给该 nav 打属性，CSS 隐藏它；展开＝摘属性；
4. 每秒自愈一次，列表被 React 重挂后自动补回表头；卸载时摘表头、属性与自己的 `<style>`。

## 安装与生效

`link:` 形态；client 半改动 `Ctrl+F5`／重开 DSH 窗口生效（新增 bundle 才需要整轮重启）。

## 自测

```bash
node dsh-plugins/dsh-sidebar-fold/sidebar-fold.test.mjs
```

源码级判据：只认 `nav[class*="panelList"]`、表头必须插在列表前、折叠标记只打在 nav 上、
不得写 `document.body`／`documentElement`、不得另存 `localStorage`、不得接管整栏 `toggleSidebar`。
实机点击与换肤下的可见性仍属人工点验面。

## 已知边界

- 官方若改掉 nav 类名（不再含 `panelList`）或换渲染结构，表头会静默不出现——不会误折叠别的区域。
- 表头靠 1s 心跳自愈；列表重挂后最多 1 秒恢复。
- 整栏收成 56px 图标轨时表头隐藏、列表面板强制保持可见；Windows 标题栏折叠形态沿用官方隐藏行为。
- 折叠状态只活在当前页面实例里，刷新后恢复展开。
