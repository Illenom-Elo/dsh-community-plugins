/**
 * dsh-schedule-batch — 官方「自动化任务」页上的批量删除浮层（纯 client 半）。
 *
 * 用户口径（2026-10-21）：批量处理就发生在「自动化任务」插件页上，不另开一个面板。
 * 因此本插件只在 `activePanelId === 'schedules'` 时，于官方页右下角挂一个「批量管理」
 * 按钮；点开是带勾选的批量删除浮层，不注册 sidebar／main 入口。
 *
 * 所有读写都走官方 remote service（`remote.schedule.catalog()` /
 * `remote.schedule.delete({sessionId,id})`），不复制官方页面、不碰宿主字节、
 * 不另造任务存储。
 *
 * 能力边界（官方 `dsh-schedule` 服务的事实，不是本插件的选择）：
 * · remote 只有 catalog／list／history／update／delete，**没有 create，也没有
 *   pause／resume／restart**；inactive 任务的 update 会返回 `schedule_ended`。
 *   所以本浮层只做批量删除（含已结束的一次性任务），不提供「启动」假按钮。
 * · 删除会移除任务行，并连同该任务的投递记录一起消失（官方 delete 语义）。
 *   要重跑请回官方页「新建」。
 *
 * 批量删除＝逐条调用官方 delete（不打包、不吞错）；失败／未找到的条目保留勾选并
 * 在回执里逐条列出。二次确认＝点「批量删除」后出现红色确认条，再点「确认删除」
 * 才真删（8 秒内有效），避免第一下点击看起来「没反应」。
 */
window.__ModuleLoader__.load({
  id: 'dsh-schedule-batch',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    const React = require('react');
    const h = React.createElement;

    const STYLE_ID = 'dsh-schedule-batch-style';
    const OFFICIAL_PANEL_ID = 'schedules';       // 官方页在 main／sidebar 注册的 id（ui-schedule: PANEL_ID）
    const POLL_MS = 5000;                        // 浮层打开时追官方目录的一拍
    const ARM_MS = 8000;                         // 批量删除二次确认窗口

    const NOOP_SUBSCRIBE = () => () => {};
    const NOOP_SNAPSHOT = () => null;

    // L5-10（F3b）：勾选键＝sessionId+id 复合键。宿主 record.id 的全局唯一性 UNKNOWN，
    // 跨会话同 id 在旧键（仅 record.id）下会同选同删；官方 delete 本就按 sessionId+id
    // 取件，勾选键与删除键对齐后「勾谁删谁」。
    const pickKey = (record) => `${record.sessionId ?? ''}::${record.id}`;

    const CSS = `
.dsb-fab{position:fixed;right:22px;bottom:68px;z-index:1200;display:inline-flex;align-items:center;gap:7px;
  padding:8px 14px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:999px;
  background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);
  box-shadow:0 6px 20px rgba(15,23,42,.16);cursor:pointer;font-size:13px;line-height:1;font-family:inherit}
.dsb-fab:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8)}
.dsb-fab-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-business-primary,#3a7bd5)}
.dsb-drawer{position:fixed;right:22px;bottom:116px;z-index:1200;width:min(620px,calc(100vw - 44px));
  max-height:min(72vh,760px);display:flex;flex-direction:column;gap:10px;box-sizing:border-box;
  padding:14px 16px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:14px;
  background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);
  box-shadow:0 18px 60px rgba(15,23,42,.24);font-size:13px;font-family:inherit}
.dsb-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dsb-title{font-size:14px;font-weight:600;margin:0}
.dsb-muted{color:var(--dsw-alias-label-secondary,#5b6472);font-size:12px}
.dsb-spacer{flex:1 1 auto}
.dsb-chip{padding:1px 8px;border:1px solid var(--dsw-alias-border-l2,#e3e6e9);border-radius:999px;
  font-size:12px;white-space:nowrap;background:transparent}
.dsb-chip-active{color:var(--dsw-alias-state-success-primary,#3f9d63);border-color:currentColor}
.dsb-chip-inactive{color:var(--dsw-alias-state-warn-primary,#d98b17);border-color:currentColor}
.dsb-btn{padding:5px 12px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:7px;
  background:transparent;color:var(--dsw-alias-label-primary,#1f2328);cursor:pointer;font-size:12px;font-family:inherit}
.dsb-btn:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8)}
.dsb-btn:disabled{opacity:.5;cursor:default}
.dsb-btn-danger{color:var(--dsw-alias-state-error-primary,#d93025)}
.dsb-btn-danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger,#fcebe8)}
.dsb-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsb-input{flex:1 1 180px;min-width:140px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);
  border-radius:7px;background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,#1f2328);
  font-size:12px;font-family:inherit}
.dsb-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,#3a7bd5)}
.dsb-filter{padding:3px 10px;border:1px solid transparent;border-radius:999px;background:transparent;
  color:var(--dsw-alias-label-secondary,#5b6472);cursor:pointer;font-size:12px;font-family:inherit}
.dsb-filter:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8)}
.dsb-filter-on{border-color:var(--dsw-alias-border-l3,#c9d1d9);color:var(--dsw-alias-label-primary,#1f2328);
  background:var(--dsw-alias-bg-module-platform,#f2f4f6)}
.dsb-list{flex:1 1 auto;min-height:120px;max-height:44vh;overflow:auto;display:flex;flex-direction:column;gap:2px;
  border:1px solid var(--dsw-alias-border-l1,#eef1f4);border-radius:9px;padding:4px 8px}
.dsb-row{display:flex;align-items:flex-start;gap:8px;padding:7px 2px;border-bottom:1px solid var(--dsw-alias-border-l1,#f0f2f4);cursor:pointer}
.dsb-row:last-child{border-bottom:none}
.dsb-row:hover{background:var(--dsw-alias-interactive-bg-hover,#f7f9fc)}
.dsb-pick{width:14px;height:14px;margin-top:3px;accent-color:var(--dsw-alias-state-business-primary,#3a7bd5);
  cursor:pointer;flex:0 0 auto}
.dsb-row-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px}
.dsb-row-top{display:flex;align-items:center;gap:8px;min-width:0}
.dsb-row-title{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsb-row-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;
  color:var(--dsw-alias-label-secondary,#5b6472)}
.dsb-row-prompt{font-size:11px;color:var(--dsw-alias-label-tertiary,#7a8491);overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.dsb-row-prompt-full{font-size:11px;color:var(--dsw-alias-label-secondary,#5b6472);white-space:pre-wrap;
  word-break:break-word;line-height:1.5;padding:4px 6px;border-radius:6px;
  background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.08))}
.dsb-mini{padding:1px 7px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:5px;
  background:transparent;color:var(--dsw-alias-label-secondary,#5b6472);cursor:pointer;font-size:11px;font-family:inherit}
.dsb-mini:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8);color:var(--dsw-alias-label-primary,#1f2328)}
.dsb-select{padding:4px 8px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:7px;
  background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,#1f2328);font-size:12px;font-family:inherit}
.dsb-foot{display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;padding-top:2px;
  color:var(--dsw-alias-label-secondary,#5b6472);font-size:11px;line-height:1.5}
.dsb-msg{font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
.dsb-error{color:var(--dsw-alias-state-error-primary,#d93025)}
.dsb-ok{color:var(--dsw-alias-label-secondary,#5b6472)}
.dsb-empty{padding:18px 8px;text-align:center;color:var(--dsw-alias-label-secondary,#5b6472);font-size:12px}
.dsb-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;
  border:1px solid var(--dsw-alias-state-error-primary,#d93025);border-radius:8px;
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93025) 12%,var(--dsw-alias-bg-layer-1,#fff));
  color:var(--dsw-alias-label-primary,#1f2328);font-size:12px;line-height:1.5}
.dsb-confirm .dsb-muted{color:var(--dsw-alias-state-error-primary,#d93025)}
.dsb-confirm .dsb-btn{border-color:var(--dsw-alias-state-error-primary,#d93025);background:transparent;color:var(--dsw-alias-label-primary,#1f2328)}
.dsb-confirm .dsb-btn:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93025) 14%,transparent)}
.dsb-confirm .dsb-btn-confirm{background:var(--dsw-alias-state-error-primary,#d93025);border-color:var(--dsw-alias-state-error-primary,#d93025);color:#fff}
.dsb-confirm .dsb-btn-confirm:hover{filter:brightness(.92)}
@media (max-width:720px){.dsb-drawer{right:10px;left:10px;width:auto;bottom:104px}.dsb-fab{right:10px;bottom:56px}}
`;

    function ensureStyles() {
      // 热重载只换 JS，不换已注入的 <style>；内容比对后覆盖，新增浮层规则才会进来。
      let style = document.getElementById(STYLE_ID);
      if (style === null) {
        style = document.createElement('style');
        style.id = STYLE_ID;
        document.head.appendChild(style);
      }
      if (style.textContent !== CSS) style.textContent = CSS;
    }

    function fmtTime(iso) {
      if (!iso) return '—';
      const at = Date.parse(iso);
      return Number.isNaN(at) ? String(iso) : new Date(at).toLocaleString();
    }

    function freqText(record) {
      const minutes = (seconds) => Math.max(1, Math.round(Number(seconds ?? 0) / 60));
      switch (record?.kind) {
        case 'after': return `延后 ${minutes(record.afterSeconds)} 分钟（一次性）`;
        case 'at': return '指定时刻（一次性）';
        case 'every': return `每 ${minutes(record.everySeconds)} 分钟`;
        case 'daily': return `每天 ${record.time ?? '—'}`;
        case 'weekly': return `每周 ${(record.weekdays ?? []).join('、') || '—'} ${record.time ?? ''}`.trim();
        case 'cron': return `cron ${record.expression ?? '—'}`;
        default: return record?.kind || '—';
      }
    }

    function resultText(result) {
      if (result === undefined || result === null) return '无返回';
      const value = result.value ?? result.error;
      if (typeof value === 'string') return value;
      if (value && typeof value.code === 'string') return value.code;
      if (result.error && typeof result.error === 'object' && typeof result.error.message === 'string') return result.error.message;
      try { return JSON.stringify(result).slice(0, 240); } catch { return String(result); }
    }

    /**
     * 官方「自动化任务」页上的批量管理器（右下角浮层）。
     * @param props.remoteSchedule 官方 remote schedule service（catalog／delete）
     * @param props.layout         官方 layout controller（selectPanel）
     * @param props.onClose        关闭浮层
     */
    function ScheduleBatchManager({ remoteSchedule, layout, onClose }) {
      const [records, setRecords] = React.useState([]);
      const [loading, setLoading] = React.useState(false);
      const [loadErr, setLoadErr] = React.useState('');
      const [filter, setFilter] = React.useState('all');
      const [query, setQuery] = React.useState('');
      const [picked, setPicked] = React.useState(() => new Set());
      const [expanded, setExpanded] = React.useState(() => new Set());
      const [copiedKey, setCopiedKey] = React.useState('');
      const [sortBy, setSortBy] = React.useState('time');
      const [busy, setBusy] = React.useState(false);
      const [progress, setProgress] = React.useState('');
      const [arm, setArm] = React.useState(false);
      const [note, setNote] = React.useState('');
      const armTimer = React.useRef(null);
      const copyTimer = React.useRef(null);

      const disarm = React.useCallback(() => {
        clearTimeout(armTimer.current);
        setArm(false);
      }, []);

      const load = React.useCallback(async (quiet = false) => {
        if (!quiet) setLoading(true);
        let result;
        try {
          result = await remoteSchedule.catalog();
        } catch (error) {
          setLoadErr(`目录取不到：${error?.message ?? error}`);
          if (!quiet) setLoading(false);
          return;
        }
        if (!result?.ok) {
          setLoadErr(`目录取不到：${resultText(result)}`);
          if (!quiet) setLoading(false);
          return;
        }
        setRecords(Array.isArray(result.value) ? result.value : []);
        setLoadErr('');
        if (!quiet) setLoading(false);
      }, [remoteSchedule]);

      React.useEffect(() => () => {
        clearTimeout(armTimer.current);
        clearTimeout(copyTimer.current);
      }, []);

      React.useEffect(() => {
        if (busy) return undefined;
        void load();
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden === true) return;
          void load(true);
        }, POLL_MS);
        const onVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') void load(true);
        };
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisible);
        }
        return () => {
          clearInterval(timer);
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisible);
          }
        };
      }, [busy, load]);

      // 目录刷新后收掉已不存在的勾选（删除成功／他处删掉）；键＝复合键（L5-10）
      React.useEffect(() => {
        setPicked((prev) => {
          if (prev.size === 0) return prev;
          const alive = new Set(records.map(pickKey));
          const next = new Set([...prev].filter((key) => alive.has(key)));
          return next.size === prev.size ? prev : next;
        });
      }, [records]);

      // 勾选一变就回臂：确认臂绑的是"当时那批任务"，不是某个计数
      React.useEffect(() => {
        clearTimeout(armTimer.current);
        setArm(false);
      }, [picked]);

      const filtered = React.useMemo(() => {
        const q = query.trim().toLowerCase();
        const list = records.filter((record) => (filter === 'all' || record.status === filter)
          && (q === '' || `${record.title ?? ''}\n${record.prompt ?? ''}\n${record.sessionId ?? ''}`.toLowerCase().includes(q)));
        list.sort((a, b) => {
          if (sortBy === 'status') {
            const sa = a.status === 'active' ? 0 : 1;
            const sb = b.status === 'active' ? 0 : 1;
            if (sa !== sb) return sa - sb;
          } else if (sortBy === 'title') {
            return String(a.title ?? '').localeCompare(String(b.title ?? ''), 'zh-CN');
          }
          const ta = Date.parse(String(a.scheduledAt ?? '')) || 0;
          const tb = Date.parse(String(b.scheduledAt ?? '')) || 0;
          return tb - ta;
        });
        return list;
      }, [records, filter, query, sortBy]);

      const activeCount = records.filter((record) => record.status === 'active').length;
      const inactiveCount = records.length - activeCount;
      const pickedVisible = filtered.filter((record) => picked.has(pickKey(record))).length;

      const togglePick = (key) => {
        disarm();
        setPicked((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key); else next.add(key);
          return next;
        });
      };

      const toggleAllFiltered = () => {
        disarm();
        const keys = filtered.map(pickKey);
        setPicked((prev) => {
          const next = new Set(prev);
          if (keys.length > 0 && keys.every((key) => next.has(key))) for (const key of keys) next.delete(key);
          else for (const key of keys) next.add(key);
          return next;
        });
      };

      const selectInactive = () => {
        disarm();
        const keys = records.filter((record) => record.status === 'inactive').map(pickKey);
        setPicked((prev) => {
          const next = new Set(prev);
          for (const key of keys) next.add(key);
          return next;
        });
      };

      const quickCleanInactive = () => {
        const keys = records.filter((record) => record.status === 'inactive').map(pickKey);
        if (keys.length === 0) { setNote('没有已结束任务可清理'); return; }
        setPicked(new Set(keys));
        clearTimeout(armTimer.current);
        setArm(true);
        setNote(`已选中全部 ${keys.length} 条已结束任务，请点击「确认删除」生效`);
        armTimer.current = setTimeout(() => setArm(false), ARM_MS);
      };

      const toggleExpand = (event, key) => {
        event.preventDefault();
        event.stopPropagation();
        setExpanded((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key); else next.add(key);
          return next;
        });
      };

      const copyPrompt = async (event, key, text) => {
        event.preventDefault();
        event.stopPropagation();
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(String(text ?? ''));
            setCopiedKey(key);
            clearTimeout(copyTimer.current);
            copyTimer.current = setTimeout(() => setCopiedKey(''), 2000);
          } else {
            setNote('当前环境不支持剪贴板复制');
          }
        } catch (err) {
          setNote(`复制失败：${err?.message ?? err}`);
        }
      };

      const doDelete = async () => {
        disarm();
        const targets = records.filter((record) => picked.has(pickKey(record)));
        if (targets.length === 0) return;
        setBusy(true);
        setNote('');
        const failed = [];
        let ok = 0;
        for (let i = 0; i < targets.length; i += 1) {
          const record = targets[i];
          setProgress(`删除 ${i + 1}/${targets.length}…`);
          let result;
          try {
            result = await remoteSchedule.delete({ sessionId: record.sessionId, id: record.id });
          } catch (error) {
            failed.push({ record, error: String(error?.message ?? error) });
            continue;
          }
          if (result?.ok && result.value?.deleted === true) ok += 1;
          else if (result?.ok && result.value?.deleted === false) {
            failed.push({ record, error: `未删除（${result.value?.code ?? 'not_found'}）` });
          } else {
            failed.push({ record, error: resultText(result) });
          }
        }
        setBusy(false);
        setProgress('');
        setPicked(new Set(failed.map((item) => pickKey(item.record))));
        await load(true);
        const head = `已删 ${ok}/${targets.length} 个任务`;
        const tail = failed.length === 0
          ? '——删除会连同该任务的投递记录一起移除；官方服务不支持暂停/启动，已结束任务只读。'
          : `；失败 ${failed.length} 个（勾选已保留）：${failed.map((item) => `${item.record.title || item.record.id}（${item.error}）`).join('；')}`;
        setNote(head + tail);
      };

      const askDelete = () => {
        if (picked.size === 0) { setNote('先勾选要删除的任务'); return; }
        clearTimeout(armTimer.current);
        setArm(true);
        setNote('');
        armTimer.current = setTimeout(() => setArm(false), ARM_MS);
      };

      const openOfficial = () => {
        try {
          layout?.selectPanel?.(OFFICIAL_PANEL_ID);
        } catch (error) {
          setNote(`打不开官方任务页：${error?.message ?? error}`);
        }
      };

      const selectedAll = pickedVisible > 0 && pickedVisible === filtered.length;
      const summary = `${filter === 'all' ? '全部' : filter === 'active' ? '已开启' : '已结束'} ${filtered.length} 条`
        + (picked.size > 0 ? ` · 已选 ${picked.size} 个（跨筛选）` : '');

      const body = h(React.Fragment, null,
        h('div', { className: 'dsb-head' },
          h('h3', { className: 'dsb-title' }, '自动化任务 · 批量删除'),
          h('span', { className: 'dsb-chip' }, `全部 ${records.length}`),
          h('span', { className: 'dsb-chip dsb-chip-active' }, `已开启 ${activeCount}`),
          h('span', { className: 'dsb-chip dsb-chip-inactive' }, `已结束 ${inactiveCount}`),
          h('span', { className: 'dsb-spacer' }),
          h('button', {
            type: 'button', className: 'dsb-btn', disabled: busy,
            title: '把官方「自动化任务」页切到主区域',
            onClick: openOfficial,
          }, '打开官方任务页'),
          h('button', {
            type: 'button', className: 'dsb-btn', disabled: busy || loading,
            onClick: () => { disarm(); void load(); },
          }, '刷新'),
          h('button', {
            type: 'button', className: 'dsb-btn', disabled: busy,
            onClick: () => { disarm(); setNote(''); onClose?.(); },
          }, '关闭')),

        h('div', { className: 'dsb-tools' },
          ['all', 'active', 'inactive'].map((value) => h('button', {
            key: value, type: 'button',
            className: `dsb-filter${filter === value ? ' dsb-filter-on' : ''}`,
            onClick: () => setFilter(value),
          }, value === 'all' ? `全部 ${records.length}` : value === 'active' ? `已开启 ${activeCount}` : `已结束 ${inactiveCount}`)),
          h('span', { className: 'dsb-spacer' }),
          h('button', { type: 'button', className: 'dsb-btn dsb-btn-danger', disabled: busy || inactiveCount === 0, onClick: quickCleanInactive, title: '勾选全部已结束任务并立即弹出确认条' },
            `一键清理已结束 ${inactiveCount}`),
          h('button', { type: 'button', className: 'dsb-btn', disabled: busy || inactiveCount === 0, onClick: selectInactive },
            `全选已结束 ${inactiveCount}`),
          h('button', {
            type: 'button', className: 'dsb-btn', disabled: busy || filtered.length === 0,
            onClick: toggleAllFiltered,
          }, selectedAll ? '取消全选当前' : `全选当前 ${filtered.length}`)),

        h('div', { className: 'dsb-tools' },
          h('input', {
            className: 'dsb-input', value: query, placeholder: '搜标题／指令／会话 id',
            onChange: (event) => setQuery(event.target.value),
          }),
          h('select', {
            className: 'dsb-select',
            value: sortBy,
            'aria-label': '排序方式',
            onChange: (event) => setSortBy(event.target.value),
          },
            h('option', { value: 'time' }, '按触发时间'),
            h('option', { value: 'status' }, '按状态'),
            h('option', { value: 'title' }, '按标题')),
          h('span', { className: 'dsb-muted' }, summary)),

        loadErr ? h('div', { className: 'dsb-msg dsb-error' }, loadErr) : null,
        note ? h('div', { className: 'dsb-msg dsb-muted' }, note) : null,

        h('div', { className: 'dsb-list' },
          loading && records.length === 0 ? h('div', { className: 'dsb-empty' }, '正在读官方任务目录…') : null,
          !loading && filtered.length === 0 ? h('div', { className: 'dsb-empty' },
            records.length === 0 ? '官方目录里还没有任务' : '当前筛选没有匹配的任务') : null,
          filtered.map((record) => h('label', { key: pickKey(record), className: 'dsb-row' },
            h('input', {
              type: 'checkbox', className: 'dsb-pick', checked: picked.has(pickKey(record)), disabled: busy,
              onChange: () => togglePick(pickKey(record)),
              'aria-label': `选择任务 ${record.title || record.id}`,
            }),
            h('span', { className: 'dsb-row-main' },
              h('span', { className: 'dsb-row-top' },
                h('span', { className: 'dsb-row-title', title: record.title }, record.title || '(无标题)'),
                h('span', { className: `dsb-chip ${record.status === 'active' ? 'dsb-chip-active' : 'dsb-chip-inactive'}` },
                  record.status === 'active' ? '已开启' : '已结束'),
                h('span', { className: 'dsb-spacer' }),
                record.prompt ? h('button', {
                  type: 'button',
                  className: 'dsb-mini',
                  onClick: (event) => toggleExpand(event, pickKey(record)),
                }, expanded.has(pickKey(record)) ? '收起正文' : '展开正文') : null,
                record.prompt ? h('button', {
                  type: 'button',
                  className: 'dsb-mini',
                  onClick: (event) => void copyPrompt(event, pickKey(record), record.prompt),
                }, copiedKey === pickKey(record) ? '已复制' : '复制') : null),
              h('span', { className: 'dsb-row-meta' },
                h('span', { title: '下一次（或最后一次）触发时间' }, `时间 ${fmtTime(record.scheduledAt)}`),
                h('span', null, freqText(record)),
                h('span', { title: record.sessionId }, `会话 ${String(record.sessionId ?? '').slice(0, 8)}…`),
                record.lastDelivery?.deliveredAt
                  ? h('span', { title: '最近一次已确认投递' }, `上次投递 ${fmtTime(record.lastDelivery.deliveredAt)}`)
                  : null),
              h('span', {
                className: expanded.has(pickKey(record)) ? 'dsb-row-prompt-full' : 'dsb-row-prompt',
                title: record.prompt,
              }, record.prompt || '（无指令正文）'))))),

        arm ? h('div', { className: 'dsb-confirm', role: 'alert' },
          h('span', null, `确认删除 ${picked.size} 个任务？`),
          h('span', { className: 'dsb-muted' }, '会移除任务行与投递记录，不可撤销'),
          h('span', { className: 'dsb-spacer' }),
          h('button', {
            type: 'button', className: 'dsb-btn dsb-btn-confirm', disabled: busy,
            onClick: () => void doDelete(),
          }, busy ? (progress || '删除中…') : `确认删除 ${picked.size} 个`),
          h('button', {
            type: 'button', className: 'dsb-btn', disabled: busy,
            onClick: () => { disarm(); setNote('已取消删除'); },
          }, '取消')) : null,

        h('div', { className: 'dsb-tools' },
          h('button', {
            type: 'button',
            className: 'dsb-btn dsb-btn-danger',
            disabled: busy || picked.size === 0,
            title: '点一下出确认条，再点「确认删除」才真删；逐条调用官方 schedule.delete',
            onClick: askDelete,
          }, busy ? (progress || '批量删除中…') : `批量删除选中 ${picked.size} 个`),
          h('button', {
            type: 'button', className: 'dsb-btn', disabled: busy || picked.size === 0,
            onClick: () => { disarm(); setPicked(new Set()); },
          }, '清空选择'),
          h('span', { className: 'dsb-spacer' }),
          h('span', { className: 'dsb-muted' }, busy ? '处理中…' : `已选 ${picked.size}`)),

        h('div', { className: 'dsb-foot' },
          h('span', null, '官方 schedule 服务只提供 catalog/list/history/update/delete，没有暂停／启动／重启；已结束任务只读，只能删除。要重跑请回官方页「新建」。'),
          h('span', null, '删除会移除任务行与该任务的投递记录；本浮层不复制官方页面、不改宿主包。')));

      return h('div', {
        className: 'dsb-drawer',
        role: 'dialog',
        'aria-label': '自动化任务批量管理',
        onKeyDown: (event) => {
          if (event.key === 'Escape' && !event.defaultPrevented && !busy) {
            event.preventDefault();
            disarm(); setNote(''); onClose?.();
          }
        },
      }, body);
    }

    /** 官方任务页上的浮层入口：只在 `activePanelId === 'schedules'` 时出现。 */
    function ScheduleBatchOverlay({ remoteSchedule, layout, panelInfo }) {
      const info = React.useSyncExternalStore(
        panelInfo?.subscribe ?? NOOP_SUBSCRIBE,
        panelInfo?.getSnapshot ?? NOOP_SNAPSHOT,
      );
      const onPage = info?.activePanelId === OFFICIAL_PANEL_ID;
      const [open, setOpen] = React.useState(false);

      React.useEffect(() => {
        if (!onPage) setOpen(false);
      }, [onPage]);

      if (!onPage) return null;

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: 'dsb-fab',
          title: open ? '收起批量管理' : '打开自动化任务批量管理：勾选多个任务批量删除（官方页没有多选）',
          onClick: () => setOpen((prev) => !prev),
        },
          h('span', { className: 'dsb-fab-dot' }),
          open ? '收起批量管理' : '批量管理'),
        open ? h(ScheduleBatchManager, {
          remoteSchedule, layout, onClose: () => setOpen(false),
        }) : null);
    }

    // 官方 client 的约定：用 ctx.remote.<ns> 时必须同时 inject 'remote'（父服务），
    // 只注入 'remote.schedule' 时 inject() 里读 ctx.remote 会抛错，浮层整块渲染不出来。
    const inject = ['slots', 'layout', 'remote', 'remote.schedule'];

    function apply(ctx) {
      try {
        const slots = ctx.slots;
        const disposers = [];
        // 批量入口只挂在官方「自动化任务」页上（activePanelId === 'schedules'）：
        // 不再另注册 sidebar／main 面板——批量处理就发生在官方任务页，不另开一个页面。
        disposers.push(slots.inject('shell.overlay', () => slots.register({
          name: 'shell.overlay',
          id: 'schedule-batch',
          order: 80,
          inject: () => ({
            remoteSchedule: ctx.remote.schedule,
            layout: ctx.layout,
            panelInfo: ctx.layout.panelInfo,
          }),
        }, ScheduleBatchOverlay)));
        ctx.effect?.(() => () => { for (const dispose of disposers.splice(0)) dispose(); });
        ensureStyles();
      } catch (error) {
        console.error('dsh-schedule-batch: client mount failed', error);
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.OFFICIAL_PANEL_ID = OFFICIAL_PANEL_ID;
    return module.exports;
  },
});
