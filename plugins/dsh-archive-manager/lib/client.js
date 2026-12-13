window.__ModuleLoader__.load({
	id: "dsh-archive-manager",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let React = require("react");

		/**
		 * dsh-archive-manager client half.
		 *
		 * 「归档对话」侧栏面板：列出已归档会话（标题/项目/创建时间），
		 * 每行「恢复」按钮 → Host /api/archive-manager/restore → registry 写链。
		 * 恢复后侧栏会话树由 host/archived-sessions-changed 事件自动刷新，
		 * 本面板只做自身列表重取。零轮询常驻：仅打开面板时拉取＋手动/恢复后刷新。
		 */

		const PANEL_ID = "archive-manager";
		const API = "api/archive-manager";
		const h = React.createElement;

		/**
		 * 列表快照缓存（跨面板卸载存活）：侧栏切换回来时先用它渲染，再后台带 ETag 校验。
		 * ETag 命中＝列表数据没变，Host 回 304，不重传行；记录变了才收新行。
		 */
		let listSnapshot = null;

		async function fetchList(etag) {
			const headers = { accept: "application/json" };
			if (etag) headers["if-none-match"] = etag;
			const response = await fetch(`${API}/list`, { headers });
			if (response.status === 304) return { notModified: true, etag: response.headers.get("etag") || etag };
			const text = await response.text();
			let parsed;
			try { parsed = text === "" ? null : JSON.parse(text); } catch { parsed = { ok: false, error: `非 JSON 响应（HTTP ${response.status}）：${text.slice(0, 200)}` }; }
			if (!response.ok && parsed && parsed.error === undefined) parsed.error = `HTTP ${response.status}`;
			return parsed;
		}

		async function restore(sessionId) {
			const response = await fetch(`${API}/restore`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-dsh-archive-manager": "1" },
				body: JSON.stringify({ sessionId }),
			});
			const text = await response.text();
			try { return JSON.parse(text); } catch { return { ok: false, error: `恢复响应不可解析（HTTP ${response.status}）` }; }
		}

		/** 回收站式删除：Host 半把会话目录整体移到 ~/.dsh/trash/sessions/ 下（confirm 必带）。 */
		async function remove(sessionId) {
			const response = await fetch(`${API}/delete`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-dsh-archive-manager": "1" },
				body: JSON.stringify({ sessionId, confirm: true }),
			});
			const text = await response.text();
			try { return JSON.parse(text); } catch { return { ok: false, error: `删除响应不可解析（HTTP ${response.status}）` }; }
		}

		/** 从回收站移回原位（2026-10-22 加）：只动文件系统，归档 id 仍在 ⇒ 移回后须再点「恢复」归位。 */
		async function restoreTrashed(sessionId) {
			const response = await fetch(`${API}/restore-trashed`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-dsh-archive-manager": "1" },
				body: JSON.stringify({ sessionId, confirm: true }),
			});
			const text = await response.text();
			try { return JSON.parse(text); } catch { return { ok: false, error: `移回响应不可解析（HTTP ${response.status}）` }; }
		}

		/** 清理墓碑登记（03O01）：只抹归档 id ＋工作区记账位，回收站副本一律保留。confirm 必带。 */
		async function purge(sessionIds) {
			const response = await fetch(`${API}/purge`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-dsh-archive-manager": "1" },
				body: JSON.stringify({ sessionIds, confirm: true }),
			});
			const text = await response.text();
			try { return JSON.parse(text); } catch { return { ok: false, error: `清理响应不可解析（HTTP ${response.status}）` }; }
		}

		function formatTime(maybeMs) {
			if (typeof maybeMs !== "number" || !Number.isFinite(maybeMs)) return "—";
			const d = new Date(maybeMs);
			const pad = (n) => String(n).padStart(2, "0");
			return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
		}

		// ---------------------------------------------------------------- panel

		/** apply() 存下的客户端根上下文：只用来在清理墓碑后触发一次 session.list 基线重拉。 */
		let archivePanelClient;

		function ArchivePanel() {
			const [rows, setRows] = React.useState(() => listSnapshot?.rows ?? null);
			const [missing, setMissing] = React.useState(() => listSnapshot?.missing ?? []);
			const [meta, setMeta] = React.useState(() => listSnapshot?.meta ?? null);
			const [cacheNote, setCacheNote] = React.useState(() => listSnapshot ? "本地快照已复用，后台校验中…" : "");
			const [error, setError] = React.useState("");
			const [busy, setBusy] = React.useState("");
			const [notice, setNotice] = React.useState("");
			const [picked, setPicked] = React.useState(() => new Set());
			const [manageOpen, setManageOpen] = React.useState(false);
			const [armBatch, setArmBatch] = React.useState(false);
			const [batchProg, setBatchProg] = React.useState("");
			const [batchNote, setBatchNote] = React.useState("");
			const [query, setQuery] = React.useState("");
			const [wsFilter, setWsFilter] = React.useState("all");
			const [sortOrder, setSortOrder] = React.useState("desc");
			const [pendingConfirm, setPendingConfirm] = React.useState(null);
			const batchArmRef = React.useRef(null);
			const inlineConfirmRef = React.useRef(null);

			const disarmBatch = React.useCallback(() => {
				clearTimeout(batchArmRef.current);
				setArmBatch(false);
			}, []);

			const clearInlineConfirm = React.useCallback(() => {
				clearTimeout(inlineConfirmRef.current);
				setPendingConfirm(null);
			}, []);

			React.useEffect(() => () => {
				clearTimeout(batchArmRef.current);
				clearTimeout(inlineConfirmRef.current);
			}, []);

			// 勾选一变就回臂：确认条绑的是"当时那批会话"，不是某个计数
			React.useEffect(() => {
				clearTimeout(batchArmRef.current);
				setArmBatch(false);
			}, [picked]);

			const reload = React.useCallback(async () => {
				try {
					const envelope = await fetchList(listSnapshot?.etag);
					if (envelope?.notModified) {
						setCacheNote("列表未变（ETag 命中，0 行重传）");
						setError("");
						return;
					}
					if (envelope && envelope.ok === false) { setError(envelope.error ?? "list 失败"); return; }
					const nextRows = envelope?.data?.rows ?? [];
					const nextMissing = envelope?.data?.missingLog ?? [];
					const nextMeta = envelope?.meta ?? null;
					listSnapshot = { etag: envelope?.etag, rows: nextRows, missing: nextMissing, meta: nextMeta, at: Date.now() };
					setRows(nextRows);
					setMissing(nextMissing);
					setMeta(nextMeta);
					setCacheNote("");
					setError("");
				} catch (e) { setError(String(e)); }
			}, []);

			React.useEffect(() => { reload(); }, [reload]);

			// 选中项跟着列表走：恢复/删除成功后行会消失，选中集合里不留下死 id。
			React.useEffect(() => {
				setPicked((prev) => {
					if (prev.size === 0 || rows === null) return prev;
					const alive = new Set(rows.map((row) => row.sessionId));
					const next = new Set([...prev].filter((id) => alive.has(id)));
					return next.size === prev.size ? prev : next;
				});
			}, [rows]);

			const workspaceLabelOf = (row) => row.workspaceTitle ?? (row.cwd ? "未分组" : "—");
			const workspaces = React.useMemo(() => {
				const seen = new Set();
				for (const row of (rows ?? [])) seen.add(workspaceLabelOf(row));
				return [...seen].sort((a, b) => a.localeCompare(b, "zh-CN"));
			}, [rows]);

			const visibleRows = React.useMemo(() => {
				const q = query.trim().toLowerCase();
				const list = (rows ?? []).filter((row) => {
					if (wsFilter !== "all" && workspaceLabelOf(row) !== wsFilter) return false;
					if (!q) return true;
					const hay = `${row.title ?? ""}\n${row.workspaceTitle ?? ""}\n${row.cwd ?? ""}\n${row.sessionId ?? ""}`.toLowerCase();
					return hay.includes(q);
				});
				list.sort((a, b) => {
					const ta = typeof a.createdAt === "number" && Number.isFinite(a.createdAt) ? a.createdAt : 0;
					const tb = typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : 0;
					return sortOrder === "asc" ? ta - tb : tb - ta;
				});
				return list;
			}, [rows, query, wsFilter, sortOrder]);

			const visibleRowIds = visibleRows.map((row) => row.sessionId);
			const visiblePickedCount = visibleRows.filter((row) => picked.has(row.sessionId)).length;
			const allVisiblePicked = visibleRows.length > 0 && visiblePickedCount === visibleRows.length;

			const togglePick = (sessionId) => {
				disarmBatch();
				clearInlineConfirm();
				setPicked((prev) => {
					const next = new Set(prev);
					if (next.has(sessionId)) next.delete(sessionId);
					else next.add(sessionId);
					return next;
				});
			};

			const toggleAll = () => {
				disarmBatch();
				clearInlineConfirm();
				setPicked((prev) => {
					const next = new Set(prev);
					if (allVisiblePicked) for (const id of visibleRowIds) next.delete(id);
					else for (const id of visibleRowIds) next.add(id);
					return next;
				});
			};

			const onRestore = async (row) => {
				clearInlineConfirm();
				setBusy(`restore:${row.sessionId}`);
				setNotice("");
				try {
					const result = await restore(row.sessionId);
					if (result && result.ok) {
						setNotice(`已恢复「${row.title}」${result.data?.changed === false ? "（本就不在归档集合）" : ""}；侧栏应已同步出现。`);
						await reload();
					} else {
						setNotice(`恢复失败：${result?.error ?? "未知错误"}`);
					}
				} finally { setBusy(""); }
			};

			const armInlineConfirm = (spec) => {
				disarmBatch();
				clearTimeout(inlineConfirmRef.current);
				setPendingConfirm(spec);
				setNotice("");
				inlineConfirmRef.current = setTimeout(() => setPendingConfirm(null), 10000);
			};

			// 删除＝回收站式：目录整体移到 ~/.dsh/trash/sessions/，内联确认条取代阻塞式原生确认弹窗。
			const performDelete = async (row) => {
				clearInlineConfirm();
				setBusy(`delete:${row.sessionId}`);
				setNotice("");
				try {
					const result = await remove(row.sessionId);
					if (result && result.ok) {
						const data = result.data ?? {};
						const warning = data.handoffWarning?.message;
						setNotice(`已删除「${row.title}」（回收站式）：日志目录已移到 ${data.trashDir ?? "回收站"}，`
							+ `移回 ${data.originalPath ?? "原路径"} 即恢复。它已从本表移除，也不会回到侧栏（id 留在归档集合＝继续隐藏）。`
							+ (warning ? `\n⚠ ${warning}` : ""));
						await reload();
					} else {
						setNotice(`删除失败：${result?.error ?? "未知错误"}`);
					}
				} finally { setBusy(""); }
			};

			const onDelete = (row) => {
				armInlineConfirm({
					kind: "delete",
					row,
					title: `确认将「${row.title || row.sessionId}」移入回收站？`,
					detail: `目录移至 ~/.dsh/trash/sessions/，移回原路径仍可恢复（${row.sessionId}）`,
					confirmText: "确认移入回收站",
					danger: true,
				});
			};

			const pickedRows = (rows ?? []).filter((row) => picked.has(row.sessionId));

			const onBatchRestore = async () => {
				if (pickedRows.length === 0) return;
				disarmBatch();
				setBusy("batch:restore");
				setBatchNote("");
				let ok = 0;
				const failed = [];
				try {
					for (let i = 0; i < pickedRows.length; i += 1) {
						const row = pickedRows[i];
						setBatchProg(`恢复 ${i + 1}/${pickedRows.length}…`);
						try {
							const result = await restore(row.sessionId);
							if (result && result.ok) ok += 1;
							else failed.push({ sessionId: row.sessionId, title: row.title, error: result?.error ?? "未知错误" });
						} catch (e) {
							failed.push({ sessionId: row.sessionId, title: row.title, error: String(e) });
						}
					}
					setPicked(new Set(failed.map((entry) => entry.sessionId)));
					setBatchNote(`批量恢复：成功 ${ok} 条${failed.length > 0 ? `，失败 ${failed.length} 条（勾选已保留）：${failed.map((entry) => `「${entry.title}」${entry.error}`).join("；")}` : ""}。恢复＝取消归档，不动会话正文。`);
					await reload();
				} finally { setBusy(""); setBatchProg(""); }
			};

			const onBatchDelete = async () => {
				if (pickedRows.length === 0) return;
				disarmBatch();
				setBusy("batch:delete");
				setBatchNote("");
				let ok = 0;
				const failed = [];
				const warnings = [];
				try {
					for (let i = 0; i < pickedRows.length; i += 1) {
						const row = pickedRows[i];
						setBatchProg(`删除 ${i + 1}/${pickedRows.length}…`);
						try {
							const result = await remove(row.sessionId);
							if (result && result.ok) {
								ok += 1;
								if (result.data?.handoffWarning?.message) warnings.push(result.data.handoffWarning.message);
							} else failed.push({ sessionId: row.sessionId, title: row.title, error: result?.error ?? "未知错误" });
						} catch (e) {
							failed.push({ sessionId: row.sessionId, title: row.title, error: String(e) });
						}
					}
					setPicked(new Set(failed.map((entry) => entry.sessionId)));
					setBatchNote(`批量删除：成功 ${ok} 条${failed.length > 0 ? `，失败 ${failed.length} 条（勾选已保留）：${failed.map((entry) => `「${entry.title}」${entry.error}`).join("；")}` : ""}。`
						+ (ok > 0 ? " 已删除的会话目录在 ~/.dsh/trash/sessions/，移回原路径后可恢复。" : "")
						+ (warnings.length > 0 ? ` ⚠ ${warnings.length} 条删除时交接过期：${warnings[0]}` : ""));
					await reload();
				} finally { setBusy(""); setBatchProg(""); }
			};

			const askBatchDelete = () => {
				if (pickedRows.length === 0) { setBatchNote("先勾选要删除的会话"); return; }
				clearTimeout(batchArmRef.current);
				setArmBatch(true);
				setBatchNote("");
				batchArmRef.current = setTimeout(() => setArmBatch(false), 8000);
			};

			// 清理墓碑登记（2026-10-08 · 03O01，用户裁定「只清记录、保留回收站副本」）：
			// 抹掉归档 id ＋工作区记账位，让侧栏启动警告与本表的「已删除」区都清零；
			// ~/.dsh/trash 下的会话目录一个不动 —— 移回原路径仍可原位复活。
			const runPurge = async (targets) => {
				setBusy("purge");
				setNotice("");
				try {
					const result = await purge(targets.map((row) => row.sessionId));
					if (result && result.ok) {
						const purged = result.data?.purged ?? [];
						const failed = result.data?.failed ?? [];
						setNotice(`已清理 ${purged.length} 条已删除会话的登记记录（归档 id ＋工作区记账位）；`
							+ `回收站副本全部保留（~/.dsh/trash/sessions/），移回原路径仍可原位复活。`
							+ (failed.length > 0 ? ` 失败 ${failed.length} 条：${failed.map((f) => `${f.sessionId}（${f.error}）`).join("；")}` : ""));
						await reload();
						try { await archivePanelClient?.sessions?.refresh?.(); } catch { /* 基线重拉失败不阻断面板 */ }
						return true;
					}
					setNotice(`清理失败：${result?.error ?? "未知错误"}`);
					return false;
				} finally { setBusy(""); }
			};

			const performRestoreTrashed = async (row) => {
				clearInlineConfirm();
				setBusy("restore-trashed");
				setNotice("");
				try {
					const result = await restoreTrashed(row.sessionId);
					if (result && result.ok) {
						setNotice(`已移回原位：${result.data?.restoredTo ?? row.originalPath ?? "原路径"}。`
							+ `它现在列在上方「可恢复」区，点「恢复」即可归位。`);
						await reload();
						return true;
					}
					setNotice(`移回失败：${result?.error ?? "未知错误"}`);
					return false;
				} finally { setBusy(""); }
			};

			const onRestoreTrashed = (row) => {
				armInlineConfirm({
					kind: "restore-trashed",
					row,
					title: `确认将 ${row.sessionId} 从回收站移回原位？`,
					detail: `仅移回目录至 ${row.originalPath ?? "原路径"}（如目标已存在同名目录将拒绝），随后在上方点「恢复」归位`,
					confirmText: "确认移回原位",
					danger: false,
				});
			};

			const onPurge = (row) => {
				armInlineConfirm({
					kind: "purge",
					row,
					title: `确认清理 ${row.sessionId} 的墓碑登记记录？`,
					detail: `只抹除归档 id 与工作区记账，回收站副本（${row.trashDir ?? "~/.dsh/trash/sessions/"}）完整保留`,
					confirmText: "确认清理记录",
					danger: false,
				});
			};

			const onPurgeAll = () => {
				armInlineConfirm({
					kind: "purge-all",
					title: `确认清理全部 ${missing.length} 条已删除会话的登记记录？`,
					detail: "仅清除启动警告与登记记录；~/.dsh/trash/sessions/ 下副本全部保留",
					confirmText: `确认清理 ${missing.length} 条`,
					danger: false,
				});
			};

			const executePendingConfirm = async () => {
				if (!pendingConfirm) return;
				const spec = pendingConfirm;
				if (spec.kind === "delete" && spec.row) await performDelete(spec.row);
				else if (spec.kind === "restore-trashed" && spec.row) await performRestoreTrashed(spec.row);
				else if (spec.kind === "purge" && spec.row) { clearInlineConfirm(); await runPurge([spec.row]); }
				else if (spec.kind === "purge-all") { clearInlineConfirm(); await runPurge(missing); }
			};

			return h("div", { className: "dam-root", "data-dsh-archive-manager-view": "" },
				h("header", { className: "dam-header" },
					h("h2", null, "归档对话"),
					h("span", { className: "dam-muted" }, rows === null ? "读取中…" : `共 ${rows.length} 条可恢复${missing.length > 0 ? `（另有 ${missing.length} 条已删除）` : ""}`),
					h("span", { className: "dam-chip" }, "恢复＝取消归档，不动会话文件"),
					h("span", { className: "dam-chip" }, "删除＝移入回收站（~/.dsh/trash），本表不再显示；移回原路径后点「恢复」归位"),
					// 增量读取自证（03O05）：本轮真读多少行／复用多少行，直接摆在标题行，
					// 免得「好像快了」变成无从核对的传言。
					meta && typeof meta.rowsRead === "number"
						? h("span", { className: "dam-chip", title: "指纹＝会话日志的 mtime+size；变了才重读。只统计本轮可恢复行的标题读取，删除/清理等写操作后会整批重读。" },
							meta.rowsReused > 0 ? `增量：复用 ${meta.rowsReused} 行 · 新读 ${meta.rowsRead} 行` : `全量：新读 ${meta.rowsRead} 行`)
						: null,
					cacheNote ? h("span", { className: "dam-chip", title: "进入面板先用本地快照渲染，再带 ETag 向 Host 校验；没变就不重传行。" }, cacheNote) : null,
					h("button", { className: "dam-btn", onClick: reload, disabled: busy !== "" }, "刷新"),
				),
				error ? h("div", { className: "dam-notice dam-error" }, `数据面错误：${error}`) : null,
				notice ? h("div", { className: "dam-notice" }, notice) : null,
				pendingConfirm ? h("div", { className: `dam-confirm${pendingConfirm.danger ? "" : " dam-confirm-soft"}`, role: "alert" },
					h("span", null, pendingConfirm.title),
					h("span", { className: "dam-muted" }, pendingConfirm.detail),
					h("span", { className: "dam-spacer" }),
					h("button", {
						className: `dam-btn ${pendingConfirm.danger ? "dam-btn-confirm" : "dam-primary"}`,
						disabled: busy !== "",
						onClick: () => void executePendingConfirm(),
					}, pendingConfirm.confirmText),
					h("button", {
						className: "dam-btn",
						disabled: busy !== "",
						onClick: clearInlineConfirm,
					}, "取消")) : null,
				rows !== null && rows.length > 0 ? h("div", { className: "dam-filterbar" },
					h("input", {
						type: "search",
						className: "dam-input",
						value: query,
						placeholder: "搜索标题／工作区／路径／会话 id",
						"aria-label": "搜索归档会话",
						onChange: (event) => setQuery(event.target.value),
					}),
					h("select", {
						className: "dam-select",
						value: wsFilter,
						"aria-label": "按工作区筛选",
						onChange: (event) => setWsFilter(event.target.value),
					},
						h("option", { value: "all" }, `全部工作区 (${rows.length})`),
						workspaces.map((ws) => h("option", { key: ws, value: ws }, ws))),
					h("button", {
						type: "button",
						className: "dam-btn",
						title: "切换创建时间排序",
						onClick: () => setSortOrder((prev) => prev === "desc" ? "asc" : "desc"),
					}, sortOrder === "desc" ? "最新优先" : "最早优先"),
					query || wsFilter !== "all"
						? h("button", {
							type: "button",
							className: "dam-btn",
							onClick: () => { setQuery(""); setWsFilter("all"); },
						}, "重置筛选")
						: null,
					h("span", { className: "dam-muted" }, `显示 ${visibleRows.length}/${rows.length}`)) : null,
				pickedRows.length > 0 ? h("div", { className: "dam-batch" },
					h("span", { className: "dam-muted" }, `已勾选 ${pickedRows.length} 条`),
					h("button", {
						type: "button",
						className: "dam-btn dam-primary",
						disabled: busy !== "",
						onClick: () => void onBatchRestore(),
					}, busy === "batch:restore" ? (batchProg || "恢复中…") : `批量恢复选中 ${pickedRows.length} 条`),
					h("button", {
						type: "button",
						className: "dam-btn dam-danger",
						disabled: busy !== "",
						onClick: () => { setManageOpen(true); askBatchDelete(); },
					}, `批量删除选中 ${pickedRows.length} 条`),
					h("button", {
						type: "button",
						className: "dam-btn",
						disabled: busy !== "",
						onClick: () => setPicked(new Set()),
					}, "清空选择")) : null,
				rows !== null && rows.length === 0 && missing.length === 0
					? h("div", { className: "dam-section dam-muted" }, "没有已归档的会话。会话右键「归档会话」后会出现在这里。")
					: null,
				rows && rows.length > 0 && visibleRows.length === 0
					? h("div", { className: "dam-section dam-muted" }, "当前筛选条件没有匹配的归档会话。")
					: null,
				visibleRows.length > 0
					? h("table", { className: "dam-table" },
						h("thead", null, h("tr", null,
							h("th", { className: "dam-col-check" },
								h("input", {
									type: "checkbox",
									className: "dam-pick",
									checked: allVisiblePicked,
									disabled: busy !== "",
									"aria-label": allVisiblePicked ? "取消全选当前列表" : "全选当前列表",
									onChange: toggleAll,
								})),
							h("th", null, "标题"),
							h("th", null, "项目"),
							h("th", { className: "dam-nowrap" }, "创建时间"),
							h("th", null, "操作"),
						)),
						h("tbody", null, visibleRows.map((row) => h("tr", { key: row.sessionId },
							h("td", { className: "dam-col-check" },
								h("input", {
									type: "checkbox",
									className: "dam-pick",
									checked: picked.has(row.sessionId),
									disabled: busy !== "",
									"aria-label": `勾选「${row.title}」`,
									onChange: () => togglePick(row.sessionId),
								})),
							h("td", { title: `${row.sessionId}（来源：${row.source ?? "—"}${row.readError ? `；读取错误：${row.readError}` : ""}）` },
								h("div", null, row.title),
								row.titleFolded ? null : h("span", { className: "dam-muted" }, "（无标题＝日志里确无 session/title 事件且无人类文本）"),
							),
							h("td", { title: row.workspacePath ?? row.cwd ?? "" }, workspaceLabelOf(row)),
							h("td", { className: "dam-nowrap" }, formatTime(row.createdAt)),
							h("td", null,
								h("button", {
									className: "dam-btn dam-primary",
									disabled: busy !== "",
									onClick: () => onRestore(row),
								}, busy === `restore:${row.sessionId}` ? "恢复中…" : "恢复"),
								h("button", {
									className: "dam-btn dam-danger",
									disabled: busy !== "",
									onClick: () => onDelete(row),
								}, busy === `delete:${row.sessionId}` ? "删除中…" : "删除"),
							),
						))),
					)
					: null,
				missing.length > 0
					? h("section", { className: "dam-section" },
						h("div", { className: "dam-muted" },
							`已删除 ${missing.length} 条：会话日志已不在磁盘上（回收站式删除），故不列进上表；`
							+ `id 仍留在归档集合里＝侧栏始终隐藏它们。点「移回原位」即把回收站目录移回原路径，`
							+ `本面板会把它重新列进上表，再点「恢复」即原位复活（两步，不自动解掩）。`),
						h("div", { className: "dam-header" },
							h("button", {
								className: "dam-btn",
								disabled: busy !== "",
								onClick: onPurgeAll,
							}, busy === "purge" ? "清理中…" : `清理全部 ${missing.length} 条登记记录`),
							h("span", { className: "dam-muted" }, "只抹归档 id ＋工作区记账位；回收站副本一律保留（移回原路径仍可复活）"),
						),
						h("table", { className: "dam-table" },
							h("thead", null, h("tr", null,
								h("th", null, "会话 id"),
								h("th", { className: "dam-nowrap" }, "删除时间"),
								h("th", null, "原路径（移回目标）"),
								h("th", { className: "dam-nowrap" }, "操作"),
							)),
							h("tbody", null, missing.map((row) => h("tr", { key: row.sessionId },
								h("td", null, row.sessionId),
								h("td", { className: "dam-nowrap" }, row.deletedAt === undefined ? "—" : formatTime(Date.parse(row.deletedAt))),
								h("td", { title: row.trashDir ?? "" }, row.originalPath ?? "（找不到回收站条目：日志被手工移走？）"),
								h("td", { className: "dam-nowrap" },
									h("button", {
										className: "dam-btn",
										disabled: busy !== "" || row.originalPath === undefined,
										title: row.originalPath === undefined
											? "指引里没有原路径，无法自动移回（可手工移动）"
											: `把 ${row.trashDir ?? "回收站目录"} 整体移回 ${row.originalPath}`,
										onClick: () => onRestoreTrashed(row),
									}, busy === "restore-trashed" ? "移回中…" : "移回原位"),
									" ",
									h("button", {
										className: "dam-btn",
										disabled: busy !== "",
										onClick: () => onPurge(row),
									}, busy === "purge" ? "清理中…" : "清理记录"),
								),
							))),
						),
					)
					: null,
				h("button", {
					type: "button",
					className: "dam-fab",
					title: manageOpen ? "收起批量管理" : "打开归档对话批量管理：勾选多个会话批量恢复或删除",
					onClick: () => {
						if (manageOpen) { disarmBatch(); setBatchNote(""); }
						setManageOpen((prev) => !prev);
					},
				},
					h("span", { className: "dam-fab-dot" }),
					manageOpen ? "收起批量管理" : "批量管理"),
				manageOpen ? h("div", {
					className: "dam-drawer",
					role: "dialog",
					"aria-label": "归档对话批量管理",
					onKeyDown: (event) => {
						if (event.key === "Escape" && !event.defaultPrevented && busy === "") {
							event.preventDefault();
							disarmBatch(); setBatchNote(""); setManageOpen(false);
						}
					},
				},
					h("div", { className: "dam-dhead" },
						h("h3", { className: "dam-dtitle" }, "归档对话 · 批量管理"),
						h("span", { className: "dam-chip" }, `可恢复 ${rows === null ? "—" : rows.length}`),
						missing.length > 0 ? h("span", { className: "dam-chip" }, `已删除 ${missing.length}`) : null,
						h("span", { className: "dam-spacer" }),
						h("button", { className: "dam-btn", disabled: busy !== "", onClick: () => { disarmBatch(); void reload(); } }, "刷新"),
						h("button", { className: "dam-btn", disabled: busy !== "", onClick: () => { disarmBatch(); setBatchNote(""); setManageOpen(false); } }, "关闭")),
					h("div", { className: "dam-tools" },
						h("button", {
							className: "dam-btn", disabled: busy !== "" || !rows || rows.length === 0, onClick: toggleAll,
						}, rows && pickedRows.length === rows.length ? "取消全选" : `全选当前 ${rows?.length ?? 0}`),
						h("button", {
							className: "dam-btn", disabled: busy !== "" || pickedRows.length === 0,
							onClick: () => { disarmBatch(); setPicked(new Set()); setBatchNote(""); },
						}, "清空选择"),
						h("span", { className: "dam-muted" }, pickedRows.length > 0 ? `已选 ${pickedRows.length} 条` : "未选择"),
						h("span", { className: "dam-spacer" }),
						h("span", { className: "dam-muted" }, "恢复＝取消归档；删除＝移入回收站")),
					error ? h("div", { className: "dam-msg dam-error" }, `数据面错误：${error}`) : null,
					batchNote ? h("div", { className: "dam-msg dam-muted" }, batchNote) : null,
					h("div", { className: "dam-dlist" },
						rows === null ? h("div", { className: "dam-empty" }, "正在读取归档列表…") : null,
						rows !== null && visibleRows.length === 0 ? h("div", { className: "dam-empty" }, rows.length === 0 ? "没有已归档的会话。" : "当前筛选条件没有匹配的归档会话。") : null,
						visibleRows.map((row) => h("label", { key: row.sessionId, className: "dam-drow" },
							h("input", {
								type: "checkbox", className: "dam-check", checked: picked.has(row.sessionId), disabled: busy !== "",
								onChange: () => togglePick(row.sessionId),
								"aria-label": `选择「${row.title}」`,
							}),
							h("span", { className: "dam-drow-main" },
								h("span", { className: "dam-drow-title", title: row.sessionId }, row.title || "(无标题)"),
								h("span", { className: "dam-drow-meta" },
									h("span", null, row.workspaceTitle ?? (row.cwd ? "未分组" : "—")),
									h("span", null, formatTime(row.createdAt)),
									row.readError ? h("span", { className: "dam-error" }, `读取错误：${row.readError}`) : null))))),
					armBatch ? h("div", { className: "dam-confirm", role: "alert" },
						h("span", null, `确认删除 ${pickedRows.length} 条会话？`),
						h("span", { className: "dam-muted" }, "移入 ~/.dsh/trash/sessions/，移回原路径可恢复"),
						h("span", { className: "dam-spacer" }),
						h("button", {
							className: "dam-btn dam-btn-confirm", disabled: busy !== "",
							onClick: () => void onBatchDelete(),
						}, busy === "batch:delete" ? (batchProg || "删除中…") : `确认删除 ${pickedRows.length} 条`),
						h("button", {
							className: "dam-btn", disabled: busy !== "",
							onClick: () => { disarmBatch(); setBatchNote("已取消删除"); },
						}, "取消")) : null,
					h("div", { className: "dam-tools" },
						h("button", {
							className: "dam-btn dam-primary", disabled: busy !== "" || pickedRows.length === 0,
							onClick: () => void onBatchRestore(),
						}, busy === "batch:restore" ? (batchProg || "批量恢复中…") : `批量恢复选中 ${pickedRows.length} 条`),
						h("button", {
							className: "dam-btn dam-danger", disabled: busy !== "" || pickedRows.length === 0,
							onClick: askBatchDelete,
						}, busy === "batch:delete" ? (batchProg || "批量删除中…") : `批量删除选中 ${pickedRows.length} 条`),
						h("span", { className: "dam-spacer" }),
						h("span", { className: "dam-muted" }, busy ? "处理中…" : `共 ${pickedRows.length} 条已选`)),
					h("div", { className: "dam-foot" },
						h("span", null, "逐条复用单条恢复／删除接口；失败行保留勾选并逐条列出原因。"),
						h("span", null, "删除＝回收站式（~/.dsh/trash/sessions/）；恢复＝取消归档、不动会话正文。"))) : null,
			);
		}

		function ArchiveIcon({ size }) {
			return h("svg", {
				"data-dsh-panel-entry": PANEL_ID,
				viewBox: "0 0 16 16", width: size, height: size, fill: "none",
				stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
			},
				h("rect", { x: 2, y: 2.5, width: 12, height: 3.5, rx: 1 }),
				h("path", { d: "M3 6v7.5h10V6M6 9h4" }));
		}

		// ---------------------------------------------------------------- styles

		// 面板白底 + 与左侧栏一体化（2026-10-05 用户两次裁定）：
		// ① **白底用半透明 rgba(255,255,255,.92)**（--dam-panel-bg 便于一处调，alpha 下限 0.85）。
		//    返修记录：上一版曾按「透明继承宿主底色」改成 transparent，**实测导致本面板没有白底**
		//    （宿主 main 容器本身无底色）——所以默认必须自己刷半透明白底，透明继承只在实测确认
		//    宿主容器有底色时才用。
		// ② 直角与去边界：面板根 border-radius:0；并用 :has(> .dam-root) **只命中本面板的直接父容器**
		//    把它的圆角与左边框色归零（截图里左上角圆弧与左侧栏之间的竖直分界线都出自宿主那一层）。
		//    **只归零这两项，且只命中直接父容器** —— 事故实证（2026-10-05，用户报「新对话里错误应用灰底」）：
		//    早先写成 `:has(> .dam-root),:has(> * > .dam-root){border-radius:0;box-shadow:none;…}`，
		//    其中 `> * >` 会匹配**所有祖父级容器**、且 `box-shadow:none` 把宿主的浮起层次抹掉，
		//    结果**承载所有面板（含新对话）的共享外层容器**被误改：无头 Chrome 实测该容器
		//    radius 由 12px 变 0px、box-shadow 变 none → 下层底色透出＝灰底。
		//    现只清圆角与左边框色、且不碰 box-shadow；Chromium 若不支持 :has() 则整条退化为无副作用。
		// ③ 文字/边框仍完全不透明（.clinerules/02 实测坑：半透明底＋半透明文字会白底白字）。
		// ④ 边缝消融（2026-10-05 用户「边界感未消除，边界的蓝色看如何消融」）：面板**左移 1px**（margin-left:-1px）
		//    盖住与左侧栏之间那条 1px 接缝（宿主侧栏的边缘高光/阴影呈淡蓝紫色），**不改宿主样式**——
		//    改宿主会连带影响聊天区/新对话等界面（已实测踩过，见 skill 已知坑）。负 margin 属"用面板盖住接缝"，
		//    影响面仅限本面板。
		// ⑥ 透明度同步 + 边界消融（2026-10-05 用户「透明度还没跟左侧栏同步，边界也还存在」）。
		//    CDP 9222 实测基准：左栏 bg=rgba(247,249,254,0.78)、box-shadow=rgba(139,155,201,0.35) 8px 0 34px
		//    （**蓝紫阴影投向右侧＝蓝色边界感来源**）、radius=0；中央列 bg=transparent、**radius=16px**
		//    （**面板左上角圆弧来源**）。据此：① 面板底＝左栏同色同 alpha；② 去掉左栏蓝紫阴影 + 中央列圆角。
		//    ⚠ 属宿主 UI 样式面（经用户要求后执行）；宿主有更高优先级声明，故重复属性选择器 + !important。
		// ⑦ 面板内元素的白底清理（2026-10-05 用户「『恢复＝取消归档…』『删除＝移入回收站…』这些地方的白底
		//    还没移除」）：**纯提示类元素一律 background:transparent**，继承面板底色，不再出现"白块"。
		//    保留白底/浅底的只有三类，各有功能性理由：①表单控件（.dam-input/.dao-input/.dao-select，
		//    输入时需要可辨识的输入区）；②表格层次（表头 #f2f4f6、隔行 #fafbfc）与按钮（点击目标需要边界）；
		//    ③状态语义 chip（.dcb-sc-* 六色，与 PMS 看板同源配色）。hover 态属瞬时反馈，保留。
		const CSS = `
.dam-root{display:flex;flex-direction:column;gap:10px;height:100%;min-height:100%;box-sizing:border-box;overflow:auto;padding:18px 22px;--dam-panel-bg:var(--dsw-alias-bg-layer-1,rgba(247,249,254,.78));background:var(--dam-panel-bg) !important;color:var(--dsw-alias-label-primary,#1f2328);font-size:13px;border-radius:0 !important;box-shadow:none !important;margin-left:-1px}
[class*=sidebarCol][class*=sidebarCol]{box-shadow:none !important}
[class*=centerCol][class*=centerCol]{border-radius:0 !important}
[class$="centerCol"] [class$="_page"]{background:var(--dsw-alias-bg-layer-1,rgba(247,249,254,.78)) !important;border-radius:0 !important;box-shadow:none !important}
:has(> .dam-root){border-radius:0;border-left-color:transparent}
.dam-root h2{font-size:16px;margin:0;color:var(--dsw-alias-label-primary,#1f2328)}
.dam-header{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dam-muted{color:var(--dsw-alias-label-secondary,#5b6472);font-size:12px}
.dam-chip{padding:1px 8px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,#e3e6e9);font-size:12px;white-space:nowrap;color:var(--dsw-alias-label-secondary,#5b6472);background:transparent}
.dam-notice{padding:6px 10px;border:1px solid var(--dsw-alias-border-l2,#d6dbe0);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#1f2328)}
.dam-error{color:var(--dsw-alias-state-error-primary,#d93025)}
.dam-filterbar,.dam-batch{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dam-batch{padding:6px 10px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:8px;background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.08))}
.dam-input,.dam-select{padding:5px 10px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:7px;background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,#1f2328);font-size:12px;font-family:inherit}
.dam-input{flex:1 1 200px;min-width:150px}
.dam-select{max-width:220px}
.dam-input:focus,.dam-select:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,#3a7bd5)}
.dam-check,.dam-pick{width:14px;height:14px;accent-color:var(--dsw-alias-state-business-primary,#3a7bd5);cursor:pointer;vertical-align:middle;flex:0 0 auto;margin-top:3px}
.dam-col-check{width:28px;text-align:center}
/* 批量管理＝右下角浮层（与自动化任务页同款）：入口常驻、勾选与批量动作都在抽屉里 */
.dam-fab{position:fixed;right:22px;bottom:68px;z-index:1200;display:inline-flex;align-items:center;gap:7px;
  padding:8px 14px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:999px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);
  box-shadow:0 6px 20px rgba(15,23,42,.16);cursor:pointer;font-size:13px;line-height:1;font-family:inherit}
.dam-fab:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8)}
.dam-fab-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-business-primary,#3a7bd5)}
.dam-drawer{position:fixed;right:22px;bottom:116px;z-index:1200;width:min(620px,calc(100vw - 44px));
  max-height:min(72vh,760px);display:flex;flex-direction:column;gap:10px;box-sizing:border-box;
  padding:14px 16px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);
  box-shadow:0 18px 60px rgba(15,23,42,.24);font-size:13px;font-family:inherit}
.dam-dhead{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dam-dtitle{font-size:14px;font-weight:600;margin:0}
.dam-spacer{flex:1 1 auto}
.dam-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dam-dlist{flex:1 1 auto;min-height:120px;max-height:44vh;overflow:auto;display:flex;flex-direction:column;gap:2px;
  border:1px solid var(--dsw-alias-border-l1,#eef1f4);border-radius:9px;padding:4px 8px}
.dam-drow{display:flex;align-items:flex-start;gap:8px;padding:7px 2px;border-bottom:1px solid var(--dsw-alias-border-l1,#f0f2f4);cursor:pointer}
.dam-drow:last-child{border-bottom:none}
.dam-drow:hover{background:var(--dsw-alias-interactive-bg-hover,#f7f9fc)}
.dam-drow-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px}
.dam-drow-title{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dam-drow-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary,#5b6472)}
.dam-msg{font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
.dam-empty{padding:18px 8px;text-align:center;color:var(--dsw-alias-label-secondary,#5b6472);font-size:12px}
.dam-foot{display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;padding-top:2px;color:var(--dsw-alias-label-secondary,#5b6472);font-size:11px;line-height:1.5}
.dam-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;
  border:1px solid var(--dsw-alias-state-error-primary,#d93025);border-radius:8px;
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93025) 12%,var(--dsw-alias-bg-layer-1,#fff));
  color:var(--dsw-alias-label-primary,#1f2328);font-size:12px;line-height:1.5}
.dam-confirm-soft{border-color:var(--dsw-alias-state-business-primary,#3a7bd5);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3a7bd5) 10%,var(--dsw-alias-bg-layer-1,#fff))}
.dam-confirm .dam-btn{border-color:var(--dsw-alias-state-error-primary,#d93025);color:var(--dsw-alias-label-primary,#1f2328)}
.dam-confirm-soft .dam-btn{border-color:var(--dsw-alias-border-l2,#d6dbe0)}
.dam-confirm .dam-btn-confirm{background:var(--dsw-alias-state-error-primary,#d93025);border-color:var(--dsw-alias-state-error-primary,#d93025);color:#fff}
@media (max-width:720px){.dam-drawer{right:10px;left:10px;width:auto;bottom:104px}.dam-fab{right:10px;bottom:56px}}
.dam-section{display:flex;flex-direction:column;gap:8px;padding:8px 0}
.dam-table{width:100%;border-collapse:collapse;font-size:12px}
.dam-table th,.dam-table td{border-bottom:1px solid var(--dsw-alias-border-l1,#e3e6e9);padding:6px 8px;text-align:left;vertical-align:top}
/* 表头固定：滚动容器是 .dam-root（整页滚），所以 th 用 sticky 贴在滚动口顶部。
   border-collapse:collapse 下 sticky 单元格的 border 会随行滚走，用 inset box-shadow 补那条底线。 */
.dam-table thead th{position:sticky;top:0;z-index:2;color:var(--dsw-alias-label-secondary,#5b6472);font-weight:500;background:var(--dsw-alias-bg-layer-1,#f2f4f6);box-shadow:inset 0 -1px 0 var(--dsw-alias-border-l2,#e3e6e9)}
.dam-table tbody tr:nth-child(even){background:transparent}
.dam-table tbody tr:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8)}
.dam-nowrap{white-space:nowrap}
.dam-btn{padding:5px 12px;border:1px solid var(--dsw-alias-border-l2,#d6dbe0);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#1f2328);cursor:pointer;font-size:12px}
.dam-btn:hover{background:var(--dsw-alias-interactive-bg-hover,#eef3f8)}
.dam-btn:disabled{opacity:.5;cursor:default}
.dam-primary{border-color:var(--dsw-alias-state-business-primary,#3a7bd5)}
/* 删除＝破坏性动作：红字红边（配色口径同宿主「完全权限」红）。与「恢复」并排留 6px 间隙。 */
.dam-danger{border-color:var(--dsw-alias-state-error-primary,#d93025);color:var(--dsw-alias-state-error-primary,#d93025)}
.dam-danger:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93025) 12%,transparent)}
.dam-table td .dam-btn+.dam-btn{margin-left:6px}
`;

		function ensureStyles() {
			// 样式元素按 STYLE_ID 复用，但内容必须覆盖：热重载只换 JS 不换已注入的 <style>，
			// 旧版早退会让新增的 .dam-fab／.dam-drawer 规则永远进不来（浮钮退回普通块级按钮）。
			let style = document.getElementById("dsh-archive-manager-style");
			if (!style) {
				style = document.createElement("style");
				style.id = "dsh-archive-manager-style";
				document.head.appendChild(style);
			}
			if (style.textContent !== CSS) style.textContent = CSS;
		}

		// ---------------------------------------------------------------- mount

		// 注入 "sessions"：清理墓碑后主动拉一次 session.list 基线。必要性＝客户端对**冷会话**
		// 只在基线快照里持有摘要，而宿主只在 session/disposed 时发移除帧；不重拉的话，
		// 刚解掩的 id 会以旧摘要之姿短暂回到侧栏（正是 2026-10-05 报障的形态）。
		// 取不到该服务时静默降级（本面板自身列表照常刷新），不因此报错。
		const inject = ["slots", "layout", "sessions"];

		function apply(ctx) {
			try {
				ensureStyles();
				const slots = ctx.slots;
				archivePanelClient = ctx;
				const disposers = [];
				disposers.push(slots.inject("sidebar.panellist", () => slots.register({
					name: "sidebar.panellist",
					id: PANEL_ID,
					order: 40,
					label: () => "归档对话",
				}, ArchiveIcon)));
				disposers.push(slots.inject("main", () => slots.register({
					name: "main",
					key: PANEL_ID,
					inject: () => ({}),
				}, ArchivePanel)));
				ctx.effect?.(() => () => { for (const dispose of disposers.splice(0)) dispose(); });
			} catch (error) {
				console.error("dsh-archive-manager: client mount failed", error);
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.PANEL_ID = PANEL_ID;
		return module.exports;
	},
});
