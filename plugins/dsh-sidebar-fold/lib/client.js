/**
 * dsh-sidebar-fold — 只折叠侧栏里的「全局面板」列表（纯 client 半）。
 *
 * 官方没有分区折叠接口：整栏折叠由官方 layout 服务负责，而
 * 插件面板列表是官方 sidebar 包直接渲染的 `nav.panelList`。
 * 本插件在这段 nav 前插入一行极简表头（左「面板」、右侧 chevron 按钮），
 * 点击只给 nav 打折叠标记，不碰新建会话、工作区、设置与折叠整栏的那条链。
 */
window.__ModuleLoader__.load({
  id: 'dsh-sidebar-fold',
  factory: () => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const STYLE_ID = 'dsh-sidebar-fold-style';
    const HEAD_CLASS = 'dsf-panels-head';
    const NAV_SELECTOR = 'nav[class*="panelList"]';
    const FOLD_ATTR = 'data-dsf-panels-folded';
    const HOST_ATTR = 'data-dsf-fold-host';
    const STORAGE_KEY = 'dsh-sidebar-fold:folded';
    const SAFETY_POLL_MS = 3000;
    const SVG_NS = 'http://www.w3.org/2000/svg';

    const CSS = `
.dsf-panels-head{display:flex;align-items:center;justify-content:space-between;flex:none;height:22px;
  box-sizing:border-box;margin:0 2px 3px;padding:0 2px 0 8px;border-radius:6px;cursor:pointer}
.dsf-panels-head:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8)}
.dsf-panels-label{font-size:11px;line-height:16px;letter-spacing:.04em;user-select:none;
  color:var(--dsw-alias-label-tertiary,#8a94a0)}
.dsf-panels-toggle{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;
  padding:0;border:none;border-radius:6px;background:transparent;cursor:pointer;
  color:var(--dsw-alias-label-secondary,#5b6472)}
.dsf-panels-toggle:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8);
  color:var(--dsw-alias-label-primary,#1f2328)}
.dsf-panels-toggle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3a7bd5);
  outline-offset:-1px}
.dsf-panels-toggle svg{display:block;transition:transform .15s ease}
.dsf-panels-toggle[aria-expanded="false"] svg{transform:rotate(180deg)}
[${HOST_ATTR}] > nav[${FOLD_ATTR}="1"]{display:none!important}
[${HOST_ATTR}][class*="collapsed"] > .${HEAD_CLASS}{display:none}
html:not([data-windows-titlebar]) [${HOST_ATTR}][class*="collapsed"] > nav[${FOLD_ATTR}="1"]{display:flex!important}
@media (prefers-reduced-motion:reduce){.dsf-panels-toggle svg{transition:none}}
`;

    function ensureStyles() {
      let style = document.getElementById(STYLE_ID);
      if (style === null) {
        style = document.createElement('style');
        style.id = STYLE_ID;
        document.head.appendChild(style);
      }
      if (style.textContent !== CSS) style.textContent = CSS;
      return style;
    }

    function readSavedFolded() {
      try {
        return typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === '1';
      } catch {
        return false;
      }
    }

    function writeSavedFolded(value) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, value ? '1' : '0');
      } catch { /* ignore storage errors */ }
    }

    function chevron() {
      const svg = document.createElementNS(SVG_NS, 'svg');
      for (const [name, value] of [
        ['viewBox', '0 0 24 24'],
        ['width', '14'],
        ['height', '14'],
        ['fill', 'none'],
        ['stroke', 'currentColor'],
        ['stroke-width', '1.8'],
        ['stroke-linecap', 'round'],
        ['stroke-linejoin', 'round'],
        ['aria-hidden', 'true'],
      ]) svg.setAttribute(name, value);
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', 'M6 14.5l6-5 6 5');
      svg.appendChild(path);
      return svg;
    }

    const inject = [];

    function apply(ctx) {
      try {
        // HMR 重挂：先拆上一个实例（它自己的 <style> 与表头），再注入新样式，
        // 避免旧 dispose 把刚注入的那份样式删掉。
        if (typeof window.__dshSidebarFoldDispose === 'function') window.__dshSidebarFoldDispose();

        const styleEl = ensureStyles();
        let folded = readSavedFolded();
        let head = null;
        let host = null;
        let nav = null;

        const panelCountOf = () => {
          if (nav === null) return 0;
          return nav.querySelectorAll('a,button,[role="menuitem"],[data-dsh-panel-entry]').length || nav.children?.length || 0;
        };

        const toggleFold = () => {
          folded = !folded;
          writeSavedFolded(folded);
          paint();
        };

        const setAttrIfChanged = (el, name, value) => {
          if (el.getAttribute(name) !== value) el.setAttribute(name, value);
        };

        const paint = () => {
          if (nav !== null) {
            if (folded) {
              if (nav.getAttribute(FOLD_ATTR) !== '1') nav.setAttribute(FOLD_ATTR, '1');
            } else if (nav.hasAttribute(FOLD_ATTR)) {
              nav.removeAttribute(FOLD_ATTR);
            }
          }
          if (head !== null) {
            const labelEl = head.querySelector('.dsf-panels-label');
            const button = head.querySelector('.dsf-panels-toggle');
            const count = panelCountOf();
            const nextText = folded && count > 0 ? `面板 (${count})` : '面板';
            if (labelEl && labelEl.textContent !== nextText) labelEl.textContent = nextText;
            const label = folded ? '展开面板列表' : '折叠面板列表';
            setAttrIfChanged(button, 'aria-expanded', folded ? 'false' : 'true');
            setAttrIfChanged(button, 'aria-label', label);
            setAttrIfChanged(button, 'title', label);
          }
        };

        const dropHead = () => {
          if (head !== null) {
            head.remove();
            head = null;
          }
          if (host !== null) {
            host.removeAttribute(HOST_ATTR);
            host = null;
          }
          if (nav !== null) {
            nav.removeAttribute(FOLD_ATTR);
            nav = null;
          }
        };

        const makeHead = () => {
          const next = document.createElement('div');
          next.className = HEAD_CLASS;
          next.title = '点击折叠／展开面板列表';
          const label = document.createElement('span');
          label.className = 'dsf-panels-label';
          label.textContent = '面板';
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'dsf-panels-toggle';
          button.appendChild(chevron());
          button.addEventListener('click', (event) => {
            event.stopPropagation();
            toggleFold();
          });
          next.addEventListener('click', () => {
            toggleFold();
          });
          next.appendChild(label);
          next.appendChild(button);
          return next;
        };

        const sync = () => {
          const current = document.querySelector(NAV_SELECTOR);
          if (current === null) {
            if (head !== null) dropHead();
            return;
          }
          if (head !== null && head.isConnected && head.nextSibling === current && current.parentElement === host) {
            nav = current;
            paint();
            return;
          }
          dropHead();
          const parent = current.parentElement;
          if (parent === null) return;
          nav = current;
          host = parent;
          host.setAttribute(HOST_ATTR, '');
          head = makeHead();
          host.insertBefore(head, current);
          paint();
        };

        sync();
        let syncTimer = null;
        const scheduleSync = () => {
          if (syncTimer !== null) return;
          syncTimer = setTimeout(() => {
            syncTimer = null;
            sync();
          }, 80);
        };
        const observer = typeof MutationObserver === 'function'
          ? new MutationObserver((records) => {
            if (head !== null && records.every((r) => head.contains(r.target))) return;
            scheduleSync();
          })
          : null;
        if (observer !== null && document.parentNode !== undefined) {
          observer.observe(document, { childList: true, subtree: true });
        }
        const onVis = () => {
          if (!document.hidden) sync();
        };
        if (typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVis);
        }
        const timer = setInterval(() => {
          if (document.hidden === true) return;
          sync();
        }, SAFETY_POLL_MS);

        const dispose = () => {
          clearInterval(timer);
          if (syncTimer !== null) {
            clearTimeout(syncTimer);
            syncTimer = null;
          }
          observer?.disconnect();
          if (typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVis);
          }
          dropHead();
          if (styleEl.isConnected) styleEl.remove();
          if (window.__dshSidebarFoldDispose === dispose) delete window.__dshSidebarFoldDispose;
        };
        window.__dshSidebarFoldDispose = dispose;
        ctx?.effect?.(() => dispose);
      } catch (error) {
        console.error('dsh-sidebar-fold: client mount failed', error);
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
