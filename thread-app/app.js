/* IMA 工作台 —— MCP Apps 2026-01-26 页面侧
 *
 *  - 顶部：笔记 / 知识库 两个工作区；左侧导航（笔记本 / 知识库），中间列表，右侧详情，底部对话框
 *  - 所有 IMA 读写都通过宿主 tools/call 转发给 thread-app/server.mjs
 *  - 「让 Agent …」动作与底部对话框通过 ui/update-model-context + ui/message 投递到会话
 *  - 独立预览：宿主预置 window.__IMA_PREVIEW__ 时改用本地 mock 宿主
 */
(() => {
  "use strict";

  const PROTOCOL_VERSION = "2026-01-26";
  const APP_VERSION = "1.7.2";
  const MAX_UI_UPLOAD = 50 * 1024 * 1024;
  const UPLOAD_CHUNK_BYTES = 512 * 1024;
  const MEDIA_LABELS = {
    1: "PDF", 2: "网页", 3: "Word", 4: "PPT", 5: "Excel / CSV", 6: "公众号文章", 7: "Markdown",
    9: "图片", 11: "笔记", 12: "AI 会话", 13: "TXT", 14: "XMind", 15: "音频", 16: "视频",
    19: "播客", 20: "HTML", 21: "EPUB", 98: "Code", 99: "文件夹",
  };
  const ICON_FOLDER = '<svg viewBox="0 0 16 16"><path d="M1.8 4.2a1 1 0 0 1 1-1h3l1.4 1.6h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-10.4a1 1 0 0 1-1-1z"/></svg>';
  const ICON_FILE = '<svg viewBox="0 0 16 16"><path d="M4 1.8h5.2L12.5 5v9.2H4z"/><path d="M9.2 1.8V5h3.3"/></svg>';

  const $ = (id) => document.getElementById(id);
  const PREVIEW = window.__IMA_PREVIEW__ || null;

  // ---- 基础工具 ----
  function esc(v) {
    return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function highlightHtml(text) {
    return esc(text).replace(/&lt;em&gt;/gi, "<em>").replace(/&lt;\/em&gt;/gi, "</em>");
  }
  function pad2(n) { return String(n).padStart(2, "0"); }
  function fmtTime(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "";
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / 1024 / 1024).toFixed(1)} MB`;
  }
  function firstLine(s) {
    return String(s || "").replace(/\s+/g, " ").trim().slice(0, 180);
  }
  function debounce(fn, ms) {
    let timer = null;
    return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
  }
  function bytesToBase64(u8) {
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step) {
      binary += String.fromCharCode.apply(null, u8.subarray(i, i + step));
    }
    return btoa(binary);
  }

  // ---- 宿主桥接 ----
  let nextId = 0;
  const pending = new Map();
  let queue = Promise.resolve();
  let hostCapabilities = {};
  let disposed = false;
  let sending = false;
  let refreshing = false;
  let notesSeq = 0;
  let kbSeq = 0;
  let noteDetailSeq = 0;
  let kbDetailSeq = 0;
  let uploadBusy = false;
  let confirmResolve = null;
  let toastTimer = null;

  function post(msg, force = false) {
    if (disposed && !force) return;
    if (PREVIEW) { PREVIEW.send(msg); return; }
    window.parent.postMessage(msg, "*");
  }
  function send(method, params = {}, timeout = 15000) {
    if (disposed) return Promise.reject(new Error("工作台已关闭"));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`请求超时：${method}`));
      }, timeout);
      pending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      post({ jsonrpc: "2.0", id, method, params });
    });
  }
  function request(method, params = {}, timeout = 15000) {
    const run = () => send(method, params, timeout);
    const p = queue.then(run, run);
    queue = p.then(() => {}, () => {});
    return p;
  }
  async function rpcTool(name, args = {}, timeout = 20000) {
    const r = await request("tools/call", { name, arguments: args }, timeout);
    if (r?.isError) throw new Error(r.content?.map((c) => c.text).join("\n") || `${name} 失败`);
    return r?.structuredContent || {};
  }
  function onMessage(e) {
    if (e.source !== window.parent) return;
    handleIncoming(e.data);
  }
  function handleIncoming(m) {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && m.method === "ui/resource-teardown") {
      cleanup();
      post({ jsonrpc: "2.0", id: m.id, result: {} }, true);
      return;
    }
    if (m.id !== undefined && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error?.message || `宿主错误：${m.error?.code ?? ""}`));
      else p.resolve(m.result);
      return;
    }
    if (m.method) handleNotification(m.method, m.params || {});
  }
  function handleNotification(method, params) {
    switch (method) {
      case "ui/notifications/host-context-changed":
        break;
      default:
        break;
    }
  }
  function cleanup() {
    disposed = true;
    window.removeEventListener("message", onMessage);
    for (const [, p] of pending) p.reject(new Error("页面实例已关闭"));
    pending.clear();
  }

  // ---- 状态 ----
  const state = {
    mode: "notes",
    configured: false,
    connError: "",
    credentialSource: null,
    credential: null,
    notebooks: [],
    knowledgeBases: [],
    activeNotebook: "",
    noteQuery: "",
    noteSearchType: 0,
    noteSort: 0,
    notes: [],
    notesCursor: "",
    notesHasMore: false,
    notesLoading: false,
    notesError: "",
    notesLoaded: false,
    nextSearchStart: 0,
    currentNoteId: null,
    noteDetail: null,
    noteDetailLoading: false,
    noteDetailError: "",
    appendOpen: false,
    appendError: "",
    kbId: null,
    kbFilter: "",
    kbPath: [],
    kbFolderId: "",
    kbQuery: "",
    kbItems: [],
    kbCursor: "",
    kbHasMore: false,
    kbLoading: false,
    kbError: "",
    kbLoaded: false,
    kbDetail: null,
  };

  function currentKb() {
    return state.knowledgeBases.find((k) => k.id === state.kbId) || null;
  }

  // ---- 顶部 / 提示 ----
  function showBanner(text) {
    $("banner-text").textContent = text;
    $("banner").hidden = false;
  }
  function hideBanner() {
    $("banner").hidden = true;
  }
  function showToast(msg, kind = "info") {
    const el = $("toast");
    el.textContent = msg;
    el.dataset.kind = kind;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3400);
  }

  // ---- 数据加载 ----
  async function refreshState({ refreshCredentials = false, reload = true } = {}) {
    if (refreshing) return;
    refreshing = true;
    try {
      const sc = await rpcTool("ima_workbench_state", refreshCredentials ? { refresh: true } : {}, 30000);
      state.configured = Boolean(sc.configured);
      state.connError = sc.error || "";
      state.credential = sc.credential || state.credential;
      state.credentialSource = sc.credentialSource || state.credential?.source || null;
      state.notebooks = Array.isArray(sc.notebooks) ? sc.notebooks : [];
      state.knowledgeBases = Array.isArray(sc.knowledgeBases) ? sc.knowledgeBases : [];
      if (state.activeNotebook && !state.notebooks.some((n) => n.folderId === state.activeNotebook)) state.activeNotebook = "";
      if (!state.kbId || !state.knowledgeBases.some((k) => k.id === state.kbId)) state.kbId = state.knowledgeBases[0]?.id || null;
      if (!state.configured) {
        state.notes = []; state.notesHasMore = false; state.notesLoaded = true;
        state.kbItems = []; state.kbHasMore = false; state.kbLoaded = true;
        state.noteDetail = null; state.currentNoteId = null; state.kbDetail = null;
        showBanner(sc.error || "未找到 IMA 凭证");
        render();
        return;
      }
      hideBanner();
      if (reload) {
        state.kbFolderId = ""; state.kbQuery = ""; state.kbPath = [];
        $("kb-search").value = "";
        state.kbDetail = null;
        const jobs = [loadNotes(true)];
        if (state.kbId) jobs.push(loadKbView(true));
        await Promise.all(jobs);
        if (state.currentNoteId) await openNote(state.currentNoteId, state.noteDetail);
      }
    } catch (e) {
      state.configured = false;
      state.connError = e.message || "读取状态失败";
      showBanner(state.connError);
    } finally {
      refreshing = false;
      render();
    }
  }

  async function loadNotes(reset) {
    if (!state.configured) return;
    const query = state.noteQuery.trim();
    const seq = ++notesSeq;
    state.notesLoading = true;
    state.notesError = "";
    if (reset) {
      state.notes = [];
      state.notesCursor = "";
      state.notesHasMore = false;
      state.nextSearchStart = 0;
      state.notesLoaded = true;
    }
    render();
    try {
      let sc;
      if (query) {
        const start = reset ? 0 : (state.nextSearchStart ?? 0);
        const end = start + 20;
        sc = await rpcTool("ima_search_notes", { query, searchType: state.noteSearchType, start, end });
        if (seq !== notesSeq) return;
        const notes = Array.isArray(sc.notes) ? sc.notes : [];
        state.notes = reset ? notes : state.notes.concat(notes);
        const more = Boolean(sc.hasMore) && notes.length > 0;
        state.notesHasMore = more;
        state.nextSearchStart = more ? (typeof sc.nextStart === "number" ? sc.nextStart : end) : null;
      } else {
        sc = await rpcTool("ima_list_notes", {
          folderId: state.activeNotebook || "",
          sortType: state.noteSort,
          cursor: reset ? "" : state.notesCursor,
          limit: 20,
        });
        if (seq !== notesSeq) return;
        const notes = Array.isArray(sc.notes) ? sc.notes : [];
        state.notes = reset ? notes : state.notes.concat(notes);
        state.notesCursor = sc.nextCursor || "";
        state.notesHasMore = Boolean(sc.hasMore) && Boolean(sc.nextCursor) && notes.length > 0;
      }
    } catch (e) {
      if (seq === notesSeq) state.notesError = e.message || "加载笔记失败";
    } finally {
      if (seq === notesSeq) {
        state.notesLoading = false;
        render();
      }
    }
  }

  function closeNoteAppend() {
    state.appendOpen = false;
    state.appendError = "";
    const text = $("note-append-text");
    if (text) text.value = "";
    const err = $("note-append-error");
    if (err) err.textContent = "";
  }

  async function openNote(noteId, meta = null) {
    closeNoteAppend();
    const fromList = state.notes.find((n) => n.noteId === noteId);
    const base = meta || fromList || state.noteDetail || {};
    state.currentNoteId = noteId;
    state.noteDetail = {
      noteId,
      title: base.title || "未命名笔记",
      folderId: base.folderId || "",
      folderName: base.folderName || "",
      modifyTime: base.modifyTime || 0,
      createTime: base.createTime || 0,
      content: null,
    };
    state.noteDetailLoading = true;
    state.noteDetailError = "";
    render();
    const seq = ++noteDetailSeq;
    try {
      const sc = await rpcTool("ima_get_note", { noteId });
      if (seq !== noteDetailSeq) return;
      if (state.noteDetail && state.noteDetail.noteId === noteId) state.noteDetail.content = String(sc.content ?? "");
    } catch (e) {
      if (seq === noteDetailSeq) state.noteDetailError = e.message || "读取笔记正文失败";
    } finally {
      if (seq === noteDetailSeq) {
        state.noteDetailLoading = false;
        render();
      }
    }
  }

  async function loadKbView(reset) {
    const kb = currentKb();
    if (!state.configured || !kb) return;
    const searching = Boolean(state.kbQuery.trim());
    const seq = ++kbSeq;
    state.kbLoading = true;
    state.kbError = "";
    if (reset) {
      state.kbItems = [];
      state.kbCursor = "";
      state.kbHasMore = false;
      state.kbLoaded = true;
    }
    render();
    try {
      let sc;
      if (searching) {
        sc = await rpcTool("ima_search_knowledge", {
          knowledgeBaseId: kb.id,
          query: state.kbQuery.trim(),
          cursor: reset ? "" : state.kbCursor,
        });
        if (seq !== kbSeq) return;
        const items = Array.isArray(sc.items) ? sc.items : [];
        state.kbItems = reset ? items : state.kbItems.concat(items);
        state.kbCursor = sc.nextCursor || "";
        state.kbHasMore = Boolean(sc.hasMore) && Boolean(sc.nextCursor) && items.length > 0;
        state.kbPath = [];
      } else {
        sc = await rpcTool("ima_list_knowledge", {
          knowledgeBaseId: kb.id,
          folderId: state.kbFolderId || "",
          cursor: reset ? "" : state.kbCursor,
          limit: 30,
        });
        if (seq !== kbSeq) return;
        const items = Array.isArray(sc.items) ? sc.items : [];
        state.kbItems = reset ? items : state.kbItems.concat(items);
        state.kbCursor = sc.nextCursor || "";
        state.kbHasMore = Boolean(sc.hasMore) && Boolean(sc.nextCursor) && items.length > 0;
        if (Array.isArray(sc.path)) state.kbPath = sc.path;
      }
    } catch (e) {
      if (seq === kbSeq) state.kbError = e.message || "加载知识库内容失败";
    } finally {
      if (seq === kbSeq) {
        state.kbLoading = false;
        render();
      }
    }
  }

  function closeKbDetail() {
    kbDetailSeq += 1;
    state.kbDetail = null;
  }

  async function readKbItem(mediaId) {
    if (!state.kbDetail) return;
    const seq = ++kbDetailSeq;
    state.kbDetail.loading = true;
    state.kbDetail.error = "";
    state.kbDetail.preview = null;
    render();
    try {
      const sc = await rpcTool("ima_read_media", { mediaId }, 60000);
      if (seq !== kbDetailSeq) return;
      if (state.kbDetail && state.kbDetail.mediaId === mediaId) state.kbDetail.preview = sc;
    } catch (e) {
      if (seq === kbDetailSeq && state.kbDetail && state.kbDetail.mediaId === mediaId) {
        state.kbDetail.error = e.message || "读取原文失败";
      }
    } finally {
      if (seq === kbDetailSeq && state.kbDetail && state.kbDetail.mediaId === mediaId) {
        state.kbDetail.loading = false;
        render();
      }
    }
  }

  async function openKbItem(item) {
    state.kbDetail = {
      mediaId: item.mediaId,
      title: item.title,
      mediaType: item.mediaType,
      parentFolderId: item.parentFolderId || "",
      loading: true,
      error: "",
      preview: null,
    };
    render();
    await readKbItem(item.mediaId);
  }

  function selectKb(kbId) {
    state.kbId = kbId;
    state.kbFolderId = "";
    state.kbQuery = "";
    $("kb-search").value = "";
    state.kbPath = [];
    state.kbItems = [];
    state.kbCursor = "";
    state.kbHasMore = false;
    closeKbDetail();
    render();
    loadKbView(true);
  }

  function openKbFolder(folderId) {
    if (!currentKb()) return;
    state.kbFolderId = folderId || "";
    state.kbQuery = "";
    $("kb-search").value = "";
    state.kbItems = [];
    state.kbCursor = "";
    state.kbHasMore = false;
    closeKbDetail();
    render();
    loadKbView(true);
  }

  function setMode(mode) {
    if (mode !== "notes" && mode !== "kb") return;
    state.mode = mode;
    render();
    if (mode === "kb" && state.configured && currentKb() && !state.kbLoaded && !state.kbLoading) loadKbView(true);
    if (mode === "notes" && state.configured && !state.notesLoaded && !state.notesLoading) loadNotes(true);
  }

  // ---- 上下文与消息 ----
  function activeContext() {
    if (state.mode === "notes") {
      const n = state.noteDetail;
      if (!n) return null;
      return {
        kind: "note",
        title: n.title,
        summary: `IMA 笔记《${n.title}》${n.folderName ? ` · ${n.folderName}` : ""}`,
        visibleLine: `笔记《${n.title}》${n.folderName ? `（${n.folderName}）` : ""}${n.modifyTime ? ` · 更新于 ${fmtTime(n.modifyTime)}` : ""}`,
        structured: { type: "note", noteId: n.noteId, title: n.title, folderId: n.folderId || "", folderName: n.folderName || "" },
      };
    }
    const kb = currentKb();
    if (!kb) return null;
    const folderLine = state.kbPath.length > 1 ? ` / ${state.kbPath.slice(1).map((p) => p.name).filter(Boolean).join(" / ")}` : "";
    const d = state.kbDetail;
    if (d) {
      return {
        kind: "kbItem",
        title: d.title,
        summary: `知识库《${kb.name}》 / ${d.title}`,
        visibleLine: `知识库《${kb.name}》${folderLine} / ${d.title}`,
        structured: {
          type: "kbItem",
          knowledgeBaseId: kb.id,
          knowledgeBaseName: kb.name,
          mediaId: d.mediaId,
          mediaType: d.mediaType,
          title: d.title,
          folderId: state.kbFolderId || "",
        },
      };
    }
    return {
      kind: "kb",
      title: kb.name,
      summary: `知识库《${kb.name}》${state.kbFolderId ? " · 文件夹" : ""}`,
      visibleLine: `知识库《${kb.name}》${folderLine}`,
      structured: { type: "kb", knowledgeBaseId: kb.id, knowledgeBaseName: kb.name, folderId: state.kbFolderId || "" },
    };
  }

  async function sendToAgent(message, ctx) {
    if (sending) return false;
    sending = true;
    updateButtons();
    showToast("正在发送到会话…");
    try {
      if (ctx) {
        try {
          await request("ui/update-model-context", {
            content: [{
              type: "text",
              text: ctx.summary,
              _meta: { "qoder/title": "IMA 上下文", "qoder/group": { title: "IMA 工作台" } },
            }],
            structuredContent: { plugin: "ima-workbench", context: ctx.structured },
          }, hostCapabilities.updateModelContext ? 8000 : 1500);
        } catch { /* 附带上下文失败不阻塞发送 */ }
      }
      await request("ui/message", {
        role: "user",
        content: [{ type: "text", text: message }],
        _meta: { "qoder/message": { target: "active", send: true } },
      }, 6000);
      showToast("已发送到会话");
      return true;
    } catch (err) {
      $("composer-input").value = message;
      autoGrowComposer();
      $("composer-input").focus();
      const raw = String(err?.message || err);
      const hint = /MCP_APP_HOST_UNAVAILABLE|MCP_APP_SESSION_REVOKED|MCP_APP_UNAVAILABLE/.test(raw)
        ? "面板连接已失效，请重新打开 IMA 工作台后重试；"
        : "";
      showToast(`${hint}发送失败：${raw}；完整内容已留在输入框`, "error");
      return false;
    } finally {
      sending = false;
      updateButtons();
    }
  }

  async function sendComposer() {
    const text = $("composer-input").value.trim();
    if (!text) { $("composer-input").focus(); return; }
    const ctx = activeContext();
    const message = ctx ? `【上下文】${ctx.visibleLine}\n【我的要求】${text}` : text;
    const sent = await sendToAgent(message, ctx);
    if (sent) {
      $("composer-input").value = "";
      autoGrowComposer();
    }
  }

  async function summarizeNote() {
    const d = state.noteDetail;
    if (!d) return;
    const ctx = activeContext();
    const msg = `请阅读并总结我的 IMA 笔记《${d.title}》的要点，列出关键结论与可行动项。`;
    if (await sendToAgent(msg, ctx)) { /* sent */ }
  }

  async function askAboutKbItem() {
    const d = state.kbDetail;
    const kb = currentKb();
    if (!d || !kb) return;
    const ctx = activeContext();
    const msg = `请阅读并分析知识库《${kb.name}》中的《${d.title}》，用要点总结主要内容并给出简短解读；若该条目无法直接读取原文，请在该知识库中搜索相关片段后回答。`;
    await sendToAgent(msg, ctx);
  }

  function copyBySelection(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.setAttribute("aria-hidden", "true");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    const prev = document.activeElement;
    try {
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      return document.execCommand("copy");
    } finally {
      ta.remove();
      if (prev && typeof prev.focus === "function") {
        try { prev.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    }
  }

  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch { /* 沙箱 iframe 无剪贴板权限时回退到选区复制 */ }
    }
    if (!copyBySelection(text)) throw new Error("剪贴板不可用");
  }

  async function copyNote() {
    const d = state.noteDetail;
    if (!d || d.content == null) return;
    try {
      await copyText(d.content);
      showToast("已复制笔记正文");
    } catch {
      showToast("复制失败：请手动选择正文复制", "error");
    }
  }

  // ---- 渲染 ----
  function render() {
    if (disposed) return;
    renderShell();
    renderSidebar();
    renderNoteList();
    renderKbList();
    renderDetail();
    renderComposerContext();
    updateButtons();
  }

  function renderShell() {
    const mode = state.mode;
    const notes = mode === "notes";
    for (const tab of document.querySelectorAll(".mode-tab")) tab.setAttribute("aria-selected", String(tab.dataset.mode === mode));
    $("side-notes").hidden = !notes;
    $("side-kb").hidden = notes;
    $("notes-toolbar").hidden = !notes;
    $("kb-toolbar").hidden = notes;
    $("notes-head").hidden = !notes;
    $("kb-head").hidden = notes || !state.kbId;
    $("kb-path").hidden = notes || !state.kbId;
    $("notes-list").hidden = !notes;
    $("kb-items").hidden = notes;
    $("notes-more").hidden = !notes || !state.notesHasMore;
    $("kb-more").hidden = notes || !state.kbHasMore;
  }

  function renderSidebar() {
    // 笔记本
    const nb = [];
    nb.push(`<button class="side-item${state.activeNotebook === "" ? " active" : ""}" data-folder="" title="全部笔记">
      <span class="side-item-main"><span class="side-item-name">全部笔记</span></span>
    </button>`);
    for (const n of state.notebooks) {
      if (n.folderType === 1) continue;
      const active = state.activeNotebook === n.folderId;
      nb.push(`<button class="side-item${active ? " active" : ""}" data-folder="${esc(n.folderId)}" title="${esc(n.name)}">
        <span class="side-item-main"><span class="side-item-name">${esc(n.name)}</span></span>
        ${n.noteCount ? `<span class="count">${n.noteCount}</span>` : ""}
      </button>`);
    }
    $("notebook-list").innerHTML = nb.join("");

    // 知识库
    const box = $("kb-list");
    if (!state.configured) {
      box.innerHTML = `<div class="list-empty">IMA 未连接</div>`;
      return;
    }
    if (!state.knowledgeBases.length) {
      box.innerHTML = `<div class="list-empty">暂无知识库</div>`;
      return;
    }
    const filter = state.kbFilter.trim().toLowerCase();
    const list = state.knowledgeBases.filter((k) => !filter || k.name.toLowerCase().includes(filter));
    if (!list.length) {
      box.innerHTML = `<div class="list-empty">没有匹配的知识库</div>`;
      return;
    }
    box.innerHTML = list.map((k) => {
      const badge = kbBadge(k);
      return `<button class="side-item${k.id === state.kbId ? " active" : ""}" data-kb-id="${esc(k.id)}" title="${esc(k.description || k.name)}">
        <span class="side-item-main">
          <span class="side-item-name">${esc(k.name)}</span>
          <span class="side-item-sub">${esc(kbMetaLine(k))}</span>
        </span>
        <span class="badge ${badge.cls}">${esc(badge.label)}</span>
      </button>`;
    }).join("");
  }

  function kbBadge(k) {
    const bt = k.baseType || "";
    const rt = k.roleType || "";
    if (bt.includes("订阅")) return { label: "订阅", cls: "sub" };
    if (bt.includes("共享") || rt.includes("成员")) return { label: "共享", cls: "share" };
    return { label: "个人", cls: "own" };
  }
  function kbMetaLine(k) {
    const parts = [];
    if (k.contentCount) parts.push(`${k.contentCount} 条`);
    if (k.memberCount > 1) parts.push(`${k.memberCount} 人`);
    if (!k.canAdd) parts.push("只读");
    return parts.join(" · ") || "空知识库";
  }

  function renderNoteList() {
    const box = $("notes-list");
    const query = state.noteQuery.trim();
    const folder = state.notebooks.find((n) => n.folderId === state.activeNotebook);
    $("notes-head-title").textContent = query ? `搜索：${query}` : (state.activeNotebook ? (folder?.name || "笔记本") : "全部笔记");
    $("notes-count").textContent = state.configured && state.notesLoaded ? `${state.notes.length}${state.notesHasMore ? "+" : ""} 篇` : "";
    if (!state.configured) { box.innerHTML = `<div class="list-empty">IMA 未连接</div>`; return; }
    if (state.notesLoading && !state.notes.length) { box.innerHTML = `<div class="list-empty"><span class="spinner"></span>加载中…</div>`; return; }
    if (state.notesError && !state.notes.length) { box.innerHTML = `<div class="list-empty error">${esc(state.notesError)}</div>`; return; }
    if (!state.notes.length) {
      box.innerHTML = `<div class="list-empty">${query ? "没有匹配的笔记" : "暂无笔记，点左下角「新建笔记」开始记录"}</div>`;
      return;
    }
    const titleSearch = query && state.noteSearchType === 0;
    box.innerHTML = state.notes.map((n, idx) => {
      const active = n.noteId === state.currentNoteId;
      const titleHtml = titleSearch && n.highlight && /<em>/i.test(n.highlight) ? highlightHtml(n.highlight) : esc(n.title);
      const snippet = firstLine(n.summary);
      return `<button class="item-card${active ? " active" : ""}" data-note-index="${idx}" title="${esc(n.title)}">
        <div class="item-title"><span class="item-title-text">${titleHtml}</span></div>
        ${snippet ? `<div class="item-snippet">${esc(snippet)}</div>` : ""}
        <div class="item-meta">${esc(n.folderName || "未分类")}${n.modifyTime ? ` · ${esc(fmtTime(n.modifyTime))}` : ""}</div>
      </button>`;
    }).join("");
    if (state.notesLoading) box.insertAdjacentHTML("beforeend", `<div class="list-empty"><span class="spinner"></span>加载中…</div>`);
    if (state.notesError) box.insertAdjacentHTML("beforeend", `<div class="list-empty error">${esc(state.notesError)}</div>`);
  }

  function renderKbList() {
    const box = $("kb-items");
    const pathEl = $("kb-path");
    const kb = currentKb();
    const searching = Boolean(state.kbQuery.trim());
    $("kb-head-title").textContent = kb
      ? (searching ? `搜索：${state.kbQuery.trim()}` : (state.kbFolderId ? (state.kbPath[state.kbPath.length - 1]?.name || "文件夹") : "根目录"))
      : "";
    $("kb-count").textContent = kb && state.kbLoaded ? `${state.kbItems.length}${state.kbHasMore ? "+" : ""} 项` : "";
    if (!kb) {
      pathEl.innerHTML = "";
    } else if (searching) {
      pathEl.innerHTML = `<span class="crumb current">搜索 “${esc(state.kbQuery.trim())}”</span>`;
    } else {
      pathEl.innerHTML = state.kbPath.map((p, i) => {
        const isRoot = i === 0;
        const active = i === state.kbPath.length - 1;
        return `<button class="crumb${active ? " current" : ""}" data-crumb="${esc(isRoot ? "" : p.folderId)}">${esc(p.name || (isRoot ? "根目录" : "文件夹"))}</button>`;
      }).join('<span class="crumb-sep">▸</span>');
    }
    if (!kb) {
      box.innerHTML = `<div class="list-empty">${state.knowledgeBases.length ? "请在左侧选择一个知识库" : "暂无知识库"}</div>`;
      return;
    }
    if (state.kbLoading && !state.kbItems.length) { box.innerHTML = `<div class="list-empty"><span class="spinner"></span>加载中…</div>`; return; }
    if (state.kbError && !state.kbItems.length) { box.innerHTML = `<div class="list-empty error">${esc(state.kbError)}</div>`; return; }
    if (!state.kbItems.length) {
      box.innerHTML = `<div class="list-empty">${searching ? "没有匹配的条目" : "这个位置还没有内容，可用上方「添加链接」或「上传文件」"}</div>`;
      return;
    }
    box.innerHTML = state.kbItems.map((it, idx) => {
      const active = state.kbDetail?.mediaId === it.mediaId;
      const meta = it.isFolder ? "文件夹" : (MEDIA_LABELS[it.mediaType] || `类型 ${it.mediaType}`);
      const hl = searching && it.highlight ? `<div class="item-snippet">${highlightHtml(it.highlight)}</div>` : "";
      return `<button class="item-card${active ? " active" : ""}" data-kb-index="${idx}" title="${esc(it.title)}">
        <div class="item-title"><span class="type-icon${it.isFolder ? " folder" : ""}">${it.isFolder ? ICON_FOLDER : ICON_FILE}</span><span class="item-title-text">${esc(it.title)}</span></div>
        <div class="item-meta">${esc(meta)}</div>${hl}
      </button>`;
    }).join("");
    if (state.kbLoading) box.insertAdjacentHTML("beforeend", `<div class="list-empty"><span class="spinner"></span>加载中…</div>`);
    if (state.kbError) box.insertAdjacentHTML("beforeend", `<div class="list-empty error">${esc(state.kbError)}</div>`);
  }

  function renderDetail() {
    const mode = state.mode;
    const showNote = mode === "notes" && Boolean(state.currentNoteId) && Boolean(state.noteDetail);
    const showKb = mode === "kb" && Boolean(state.kbDetail);
    $("detail-note").hidden = !showNote;
    $("detail-kb").hidden = !showKb;
    $("detail-empty").hidden = showNote || showKb;
    if (!showNote && !showKb) {
      $("detail-empty-text").textContent = !state.configured
        ? "IMA 未连接，请先点右上角凭证设置完成配置"
        : (mode === "notes" ? "选择一篇笔记查看内容，或新建笔记" : "选择知识库中的条目查看原文，或添加链接 / 上传文件");
    }
    if (showNote) renderNoteDetail();
    if (showKb) renderKbDetail();
  }

  function renderNoteDetail() {
    const d = state.noteDetail;
    if (!d) return;
    $("note-title").textContent = d.title || "未命名笔记";
    const metaParts = [d.folderName || "未分类"];
    if (d.modifyTime) metaParts.push(`更新于 ${fmtTime(d.modifyTime)}`);
    if (d.createTime) metaParts.push(`创建于 ${fmtTime(d.createTime)}`);
    $("note-meta").textContent = metaParts.join(" · ");
    const errEl = $("note-detail-error");
    if (state.noteDetailError) {
      errEl.textContent = state.noteDetailError;
      errEl.hidden = false;
    } else {
      errEl.hidden = true;
    }
    const contentEl = $("note-content");
    if (d.content == null) {
      if (state.noteDetailLoading) {
        contentEl.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:middle"></span> 正在加载正文…';
        contentEl.classList.add("placeholder");
      } else if (!state.noteDetailError) {
        contentEl.textContent = "（正文为空）";
        contentEl.classList.add("placeholder");
      } else {
        contentEl.textContent = "";
      }
    } else if (!d.content) {
      contentEl.textContent = "（正文为空）";
      contentEl.classList.add("placeholder");
    } else {
      contentEl.classList.remove("placeholder");
      contentEl.textContent = d.content;
    }
    $("note-append-box").hidden = !state.appendOpen;
    if (state.appendOpen) $("note-append-error").textContent = state.appendError || "";
  }

  function renderKbDetail() {
    const d = state.kbDetail;
    if (!d) return;
    const kb = currentKb();
    $("kb-item-title").textContent = d.title;
    const metaParts = [];
    if (kb) metaParts.push(`知识库《${kb.name}》`);
    if (state.kbPath.length > 1) metaParts.push(state.kbPath.slice(1).map((p) => p.name).filter(Boolean).join(" / "));
    metaParts.push(MEDIA_LABELS[d.mediaType] || `类型 ${d.mediaType}`);
    $("kb-item-meta").textContent = metaParts.filter(Boolean).join(" · ");
    const box = $("kb-item-preview");
    if (d.loading) {
      box.innerHTML = '<div class="detail-state" style="padding:28px 0"><span class="spinner"></span>正在读取原文…</div>';
      return;
    }
    if (d.error) {
      box.innerHTML = `<div class="preview-note error">${esc(d.error)}</div>
        <p class="hint-line">若这是订阅知识库中的文件，原文仅支持在 ima 客户端查看；也可以点「让 Agent 阅读分析」，让 Agent 基于该知识库检索并回答。</p>`;
      return;
    }
    const p = d.preview;
    if (!p) {
      box.innerHTML = '<div class="preview-note">点击「重新读取原文」加载内容。</div>';
      return;
    }
    if (p.kind === "text") {
      box.innerHTML = `<div class="preview-meta">${esc(p.contentType || "text/plain")} · ${p.text.length} 字符${p.truncated ? "（内容较长，已截断显示前部分）" : ""}</div>
        <pre class="preview-text">${esc(p.text)}</pre>`;
    } else if (p.kind === "note") {
      box.innerHTML = `<div class="preview-meta">IMA 笔记正文</div><pre class="preview-text">${esc(p.content || "（空）")}</pre>`;
    } else if (p.kind === "binary") {
      box.innerHTML = `<div class="preview-note">该文件（${esc(p.contentType || "未知类型")}${p.size ? ` · ${fmtBytes(p.size)}` : ""}）无法在工作台内以文本预览，请在 ima 客户端查看原文。</div>`;
    } else {
      box.innerHTML = '<div class="preview-note">暂不支持预览该条目。</div>';
    }
  }

  function renderComposerContext() {
    const ctx = activeContext();
    const row = $("composer-context");
    const tag = $("composer-ctx-tag");
    if (!ctx) {
      row.hidden = true;
      tag.textContent = "";
    } else {
      row.hidden = false;
      tag.textContent = ctx.visibleLine;
      tag.title = ctx.visibleLine;
    }
    const input = $("composer-input");
    if (ctx?.kind === "note") input.placeholder = `就笔记《${ctx.title}》向 Agent 提问，或写明你的要求…（Enter 发送）`;
    else if (ctx?.kind === "kbItem") input.placeholder = `就《${ctx.title}》向 Agent 提问，或写明你的要求…（Enter 发送）`;
    else if (ctx?.kind === "kb") input.placeholder = `就知识库《${ctx.title}》向 Agent 提问，或写明你的要求…（Enter 发送）`;
    else input.placeholder = "让 Agent 处理你的 IMA 笔记 / 知识库，或直接提问…（Enter 发送）";
  }

  function updateButtons() {
    const loaded = state.configured;
    $("btn-new-note").disabled = !loaded;
    const noteSelected = Boolean(state.mode === "notes" && state.noteDetail && state.currentNoteId && loaded);
    const addableCount = state.knowledgeBases.filter((k) => k.canAdd).length;
    $("btn-add-note-kb").disabled = !noteSelected || !addableCount;
    $("note-summarize").disabled = !noteSelected || sending;
    $("note-append-toggle").disabled = !noteSelected;
    $("note-add-kb").disabled = !noteSelected || !addableCount;
    $("note-add-kb").title = addableCount ? "" : "没有可添加内容的知识库（需要创建者权限）";
    $("note-copy").disabled = !noteSelected || state.noteDetail?.content == null;
    const kb = currentKb();
    const canAdd = Boolean(kb && kb.canAdd);
    for (const id of ["btn-add-url", "btn-upload"]) {
      $(id).disabled = !loaded || !kb || !canAdd;
      $(id).title = !kb ? "请先选择知识库" : !canAdd ? "该知识库为订阅 / 非创建者知识库，无法添加内容" : (id === "btn-add-url" ? "添加网页 / 公众号文章链接" : "上传文件到当前目录");
    }
    $("kb-item-read").disabled = !state.kbDetail || state.kbDetail.loading;
    $("kb-item-ask").disabled = !state.kbDetail || sending;
    $("composer-send").disabled = sending;
  }

  // ---- 对话框 ----
  function openCredDialog() {
    const c = state.credential || {};
    const parts = [c.configured ? "当前已配置" : "当前未配置"];
    if (c.source) parts.push(`来源：${c.source}`);
    const masks = [];
    if (c.clientIdMasked) masks.push(`Client ID ${c.clientIdMasked}`);
    if (c.apiKeyMasked) masks.push(`API Key ${c.apiKeyMasked}`);
    if (masks.length) parts.push(masks.join("，"));
    $("cred-status-line").textContent = parts.join(" · ");
    const idInput = $("cred-client-id");
    const keyInput = $("cred-api-key");
    idInput.value = "";
    keyInput.value = "";
    idInput.placeholder = c.clientIdMasked ? `已配置（${c.clientIdMasked}），留空保持不变` : "填写 IMA_CLIENT_ID";
    keyInput.placeholder = c.apiKeyMasked ? `已配置（${c.apiKeyMasked}），留空保持不变` : "填写 IMA_API_KEY";
    $("cred-env-file").textContent = c.envFile || "~/.mskit/.env";
    const warn = $("cred-env-warning");
    if (c.envOverride) {
      warn.textContent = "检测到进程环境变量 IMA_CLIENT_ID / IMA_API_KEY 优先于配置文件：保存会写入文件，但当前生效的是环境变量，移除环境变量后文件中的值才会生效。";
      warn.hidden = false;
    } else {
      warn.textContent = "";
      warn.hidden = true;
    }
    $("cred-error").textContent = "";
    $("cred-dialog").showModal();
    setTimeout(() => idInput.focus(), 30);
  }

  async function submitCred() {
    const clientId = $("cred-client-id").value.trim();
    const apiKey = $("cred-api-key").value.trim();
    const errEl = $("cred-error");
    errEl.textContent = "";
    if (!clientId && !apiKey) { errEl.textContent = "请填写 Client ID 或 API Key（留空的字段保持不变）"; return; }
    const btn = $("cred-submit");
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const sc = await rpcTool("ima_save_credentials", { clientId, apiKey });
      $("cred-dialog").close();
      showToast(`凭证已保存到 ${sc.path || "~/.mskit/.env"}`);
      await refreshState({ refreshCredentials: true, reload: true });
    } catch (e) {
      errEl.textContent = e.message || "保存凭证失败";
    } finally {
      btn.disabled = false;
    }
  }

  function confirmDialog({ title, text, okText = "确定", cancelText = "取消" }) {
    return new Promise((resolve) => {
      if (confirmResolve) confirmResolve(false);
      confirmResolve = resolve;
      $("confirm-title").textContent = title;
      $("confirm-text").textContent = text;
      $("confirm-ok").textContent = okText;
      $("confirm-cancel").textContent = cancelText;
      $("confirm-dialog").showModal();
    });
  }
  function finishConfirm(value) {
    const dlg = $("confirm-dialog");
    if (dlg.open) dlg.close();
    const resolve = confirmResolve;
    confirmResolve = null;
    if (resolve) resolve(value);
  }

  function openNewNoteDialog() {
    if (!state.configured) return;
    $("new-note-title").value = "";
    $("new-note-body").value = "";
    $("new-note-error").textContent = "";
    const opts = ['<option value="">默认位置（未分类）</option>'];
    for (const n of state.notebooks) {
      if (n.folderType === 1) continue;
      opts.push(`<option value="${esc(n.folderId)}">${esc(n.name)}</option>`);
    }
    $("new-note-folder").innerHTML = opts.join("");
    $("new-note-folder").value = state.activeNotebook || "";
    $("new-note-dialog").showModal();
    setTimeout(() => $("new-note-title").focus(), 30);
  }

  async function submitNewNote() {
    const title = $("new-note-title").value.trim();
    const content = $("new-note-body").value;
    const folderId = $("new-note-folder").value;
    const errEl = $("new-note-error");
    errEl.textContent = "";
    if (!title) { errEl.textContent = "请填写笔记标题"; return; }
    const btn = $("new-note-submit");
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const sc = await rpcTool("ima_create_note", { title, content, folderId: folderId || undefined });
      $("new-note-dialog").close();
      showToast(`已新建笔记《${title}》`);
      const folderName = folderId ? (state.notebooks.find((n) => n.folderId === folderId)?.name || "") : "";
      if (state.noteQuery) { state.noteQuery = ""; $("note-search").value = ""; }
      await loadNotes(true);
      const fresh = state.notes.find((n) => n.noteId === sc.noteId);
      await openNote(sc.noteId, fresh || { title, folderId, folderName });
    } catch (e) {
      errEl.textContent = e.message || "新建失败";
    } finally {
      btn.disabled = false;
    }
  }

  async function submitAppend() {
    const d = state.noteDetail;
    if (!d) return;
    const text = $("note-append-text").value;
    const errEl = $("note-append-error");
    errEl.textContent = "";
    if (!text.trim()) { errEl.textContent = "请填写要追加的内容"; return; }
    const ok = await confirmDialog({
      title: "确认追加内容",
      text: `将把 ${text.length} 个字符追加到《${d.title}》的末尾。追加会不可撤销地修改现有笔记，确认继续？`,
      okText: "确认追加",
    });
    if (!ok) return;
    const btn = $("note-append-submit");
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await rpcTool("ima_append_note", { noteId: d.noteId, content: text });
      showToast("已追加到笔记末尾");
      closeNoteAppend();
      const meta = { ...d };
      await openNote(d.noteId, meta);
      loadNotes(true);
    } catch (e) {
      state.appendOpen = true;
      state.appendError = e.message || "追加失败";
      render();
    } finally {
      btn.disabled = false;
    }
  }

  function openAddKbDialog() {
    const d = state.noteDetail;
    if (!d) return;
    const kbs = state.knowledgeBases.filter((k) => k.canAdd);
    if (!kbs.length) { showToast("没有可添加内容的知识库（需要创建者权限）"); return; }
    $("add-kb-note-title").textContent = d.title;
    $("add-kb-select").innerHTML = kbs.map((k) => `<option value="${esc(k.id)}">${esc(k.name)}${k.contentCount ? `（${k.contentCount} 条）` : ""}</option>`).join("");
    if (state.kbId && kbs.some((k) => k.id === state.kbId)) $("add-kb-select").value = state.kbId;
    $("add-kb-error").textContent = "";
    $("add-kb-dialog").showModal();
  }

  async function submitAddKb() {
    const d = state.noteDetail;
    const kbId = $("add-kb-select").value;
    const errEl = $("add-kb-error");
    errEl.textContent = "";
    if (!d || !kbId) { errEl.textContent = "请选择知识库"; return; }
    const btn = $("add-kb-submit");
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const kb = state.knowledgeBases.find((k) => k.id === kbId);
      await rpcTool("ima_add_note_to_kb", { noteId: d.noteId, title: d.title, knowledgeBaseId: kbId }, 30000);
      $("add-kb-dialog").close();
      showToast(`已把《${d.title}》加入知识库《${kb?.name || ""}》`);
      if (state.kbId === kbId) {
        if (state.kbFolderId || state.kbQuery) return;
        loadKbView(true);
      }
    } catch (e) {
      errEl.textContent = e.message || "添加失败";
    } finally {
      btn.disabled = false;
    }
  }

  function currentFolderLabel() {
    return state.kbPath.length > 1 ? state.kbPath.slice(1).map((p) => p.name).filter(Boolean).join(" / ") : "根目录";
  }

  function openAddUrlDialog() {
    const kb = currentKb();
    if (!kb || !kb.canAdd) return;
    $("add-url-target").textContent = `《${kb.name}》 / ${currentFolderLabel()}`;
    $("add-url-input").value = "";
    $("add-url-error").textContent = "";
    $("add-url-dialog").showModal();
    setTimeout(() => $("add-url-input").focus(), 30);
  }

  async function submitAddUrl() {
    const kb = currentKb();
    if (!kb) return;
    const errEl = $("add-url-error");
    errEl.textContent = "";
    const urls = $("add-url-input").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!urls.length) { errEl.textContent = "请至少填写一个链接"; return; }
    if (urls.length > 10) { errEl.textContent = "一次最多添加 10 个链接"; return; }
    const btn = $("add-url-submit");
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const sc = await rpcTool("ima_add_urls", { knowledgeBaseId: kb.id, folderId: state.kbFolderId || "", urls }, 60000);
      $("add-url-dialog").close();
      if (sc.failed > 0) {
        const first = sc.results?.find((r) => !r.ok);
        showToast(`已提交 ${sc.succeeded} 个，${sc.failed} 个失败${first ? `（如 ${first.url}）` : ""}`, "error");
      } else {
        showToast(`已提交 ${sc.succeeded} 个链接到知识库`);
      }
      loadKbView(true);
    } catch (e) {
      errEl.textContent = e.message || "添加链接失败";
    } finally {
      btn.disabled = false;
    }
  }

  function openUploadDialog() {
    const kb = currentKb();
    if (!kb || !kb.canAdd) return;
    $("upload-target").textContent = `《${kb.name}》 / ${currentFolderLabel()}`;
    $("upload-file").value = "";
    $("upload-error").textContent = "";
    $("upload-status").textContent = "";
    $("upload-progress").hidden = true;
    $("upload-progress-bar").style.width = "0%";
    $("upload-dialog").showModal();
  }

  function setUploadProgress(pct) {
    $("upload-progress").hidden = false;
    $("upload-progress-bar").style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }

  async function submitUpload() {
    const kb = currentKb();
    if (!kb || uploadBusy) return;
    const file = $("upload-file").files?.[0];
    const errEl = $("upload-error");
    errEl.textContent = "";
    $("upload-status").textContent = "";
    if (!file) { errEl.textContent = "请先选择文件"; return; }
    if (file.size <= 0) { errEl.textContent = "文件为空，无法上传"; return; }
    if (file.size > MAX_UI_UPLOAD) {
      errEl.textContent = `文件 ${fmtBytes(file.size)} 超过工作台 50 MB 上限，请让 Agent 用 mskit-ima-knowledge-base 技能上传。`;
      return;
    }
    const uploadId = `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const submitBtn = $("upload-submit");
    uploadBusy = true;
    submitBtn.disabled = true;
    $("upload-cancel").disabled = true;
    try {
      let offset = 0;
      while (offset < file.size) {
        const end = Math.min(offset + UPLOAD_CHUNK_BYTES, file.size);
        const buf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        $("upload-status").textContent = `正在传输 ${fmtBytes(offset)} / ${fmtBytes(file.size)}…`;
        await rpcTool("ima_upload_chunk", {
          uploadId,
          name: file.name,
          size: file.size,
          contentType: file.type || "",
          offset,
          data: bytesToBase64(buf),
          last: end >= file.size,
        }, 60000);
        offset = end;
        setUploadProgress((offset / file.size) * 95);
      }
      $("upload-status").textContent = "正在校验并写入知识库…";
      let sc = await rpcTool("ima_upload_commit", { uploadId, knowledgeBaseId: kb.id, folderId: state.kbFolderId || "" }, 300000);
      if (sc.status === "needsConfirm") {
        const yes = await confirmDialog({
          title: "存在同名文件",
          text: `知识库中已存在同名文件「${sc.fileName}」。选择「保留两者」会自动在文件名后加时间戳再上传。`,
          okText: "保留两者",
          cancelText: "取消上传",
        });
        if (!yes) {
          await rpcTool("ima_upload_abort", { uploadId }).catch(() => {});
          errEl.textContent = "已取消上传";
          $("upload-status").textContent = "";
          setUploadProgress(0);
          return;
        }
        sc = await rpcTool("ima_upload_commit", { uploadId, knowledgeBaseId: kb.id, folderId: state.kbFolderId || "", onRepeated: "keep" }, 300000);
      }
      setUploadProgress(100);
      $("upload-dialog").close();
      showToast(sc.renamed ? `已上传「${sc.fileName}」（自动重命名）` : `已上传「${sc.fileName}」`);
      loadKbView(true);
    } catch (e) {
      errEl.textContent = e.message || "上传失败";
      await rpcTool("ima_upload_abort", { uploadId }).catch(() => {});
      $("upload-status").textContent = "";
    } finally {
      uploadBusy = false;
      submitBtn.disabled = false;
      $("upload-cancel").disabled = false;
    }
  }

  function autoGrowComposer() {
    const ta = $("composer-input");
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 132)}px`;
  }

  // ---- 事件绑定 ----
  function bindStaticEvents() {
    window.addEventListener("message", onMessage);
    for (const tab of document.querySelectorAll(".mode-tab")) {
      tab.addEventListener("click", () => setMode(tab.dataset.mode));
    }
    $("banner-cred").addEventListener("click", openCredDialog);
    $("banner-retry").addEventListener("click", () => refreshState({ refreshCredentials: true, reload: true }));
    $("cred-cancel").addEventListener("click", () => $("cred-dialog").close());
    $("cred-form").addEventListener("submit", (e) => { e.preventDefault(); submitCred(); });

    $("notebook-list").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-folder]");
      if (!btn) return;
      const folder = btn.dataset.folder || "";
      if (state.activeNotebook === folder && !state.noteQuery) return;
      state.activeNotebook = folder;
      state.noteQuery = "";
      $("note-search").value = "";
      render();
      loadNotes(true);
    });
    $("kb-list").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-kb-id]");
      if (btn) selectKb(btn.dataset.kbId);
    });
    const debouncedNotesReload = debounce(() => { loadNotes(true); }, 260);
    $("note-search").addEventListener("input", () => {
      state.noteQuery = $("note-search").value;
      renderNoteList();
      debouncedNotesReload();
    });
    $("note-search-mode").addEventListener("click", () => {
      state.noteSearchType = state.noteSearchType === 0 ? 1 : 0;
      const label = state.noteSearchType === 0 ? "标题" : "正文";
      $("note-search-mode").textContent = label;
      $("note-search-mode").classList.toggle("selected", state.noteSearchType === 1);
      $("note-search").placeholder = state.noteSearchType === 0 ? "搜索笔记标题…" : "搜索笔记正文…";
      if (state.noteQuery.trim()) loadNotes(true);
    });
    $("note-sort").addEventListener("change", () => {
      state.noteSort = Number($("note-sort").value) || 0;
      if (!state.noteQuery.trim()) loadNotes(true);
    });
    $("notes-more").addEventListener("click", () => loadNotes(false));
    $("notes-list").addEventListener("click", (e) => {
      const card = e.target.closest("[data-note-index]");
      if (!card) return;
      const note = state.notes[Number(card.dataset.noteIndex)];
      if (note) openNote(note.noteId, note);
    });

    $("kb-filter").addEventListener("input", () => {
      state.kbFilter = $("kb-filter").value;
      renderSidebar();
    });
    const debouncedKbReload = debounce(() => { loadKbView(true); }, 260);
    $("kb-search").addEventListener("input", () => {
      state.kbQuery = $("kb-search").value;
      renderKbList();
      debouncedKbReload();
    });
    $("kb-path").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-crumb]");
      if (!btn) return;
      const folder = btn.dataset.crumb || "";
      if (state.kbFolderId === folder && !state.kbQuery) return;
      openKbFolder(folder);
    });
    $("kb-items").addEventListener("click", (e) => {
      const card = e.target.closest("[data-kb-index]");
      if (!card) return;
      const item = state.kbItems[Number(card.dataset.kbIndex)];
      if (!item) return;
      if (item.isFolder) openKbFolder(item.mediaId);
      else openKbItem(item);
    });
    $("kb-more").addEventListener("click", () => loadKbView(false));
    $("btn-add-url").addEventListener("click", openAddUrlDialog);
    $("btn-upload").addEventListener("click", openUploadDialog);
    $("kb-item-read").addEventListener("click", () => {
      if (state.kbDetail) readKbItem(state.kbDetail.mediaId);
    });
    $("kb-item-ask").addEventListener("click", askAboutKbItem);

    $("btn-new-note").addEventListener("click", openNewNoteDialog);
    $("new-note-cancel").addEventListener("click", () => $("new-note-dialog").close());
    $("new-note-form").addEventListener("submit", (e) => { e.preventDefault(); submitNewNote(); });
    $("note-summarize").addEventListener("click", summarizeNote);
    $("note-copy").addEventListener("click", copyNote);
    $("note-add-kb").addEventListener("click", openAddKbDialog);
    $("btn-add-note-kb").addEventListener("click", openAddKbDialog);
    $("note-append-toggle").addEventListener("click", () => {
      state.appendOpen = !state.appendOpen;
      state.appendError = "";
      if (!state.appendOpen) $("note-append-text").value = "";
      render();
      if (state.appendOpen) setTimeout(() => $("note-append-text").focus(), 20);
    });
    $("note-append-cancel").addEventListener("click", () => {
      closeNoteAppend();
      render();
    });
    $("note-append-submit").addEventListener("click", submitAppend);

    $("add-kb-cancel").addEventListener("click", () => $("add-kb-dialog").close());
    $("add-kb-submit").addEventListener("click", submitAddKb);
    $("add-url-cancel").addEventListener("click", () => $("add-url-dialog").close());
    $("add-url-submit").addEventListener("click", submitAddUrl);
    $("upload-cancel").addEventListener("click", () => { if (!uploadBusy) $("upload-dialog").close(); });
    $("upload-submit").addEventListener("click", submitUpload);
    $("upload-dialog").addEventListener("cancel", (e) => { if (uploadBusy) e.preventDefault(); });
    $("upload-file").addEventListener("change", () => {
      const f = $("upload-file").files?.[0];
      $("upload-error").textContent = "";
      $("upload-status").textContent = f ? `已选择：${f.name}（${fmtBytes(f.size)}）` : "";
      $("upload-progress").hidden = true;
    });

    $("confirm-cancel").addEventListener("click", () => finishConfirm(false));
    $("confirm-ok").addEventListener("click", () => finishConfirm(true));
    $("confirm-dialog").addEventListener("cancel", (e) => { e.preventDefault(); finishConfirm(false); });

    $("composer-input").addEventListener("input", autoGrowComposer);
    $("composer-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendComposer();
      }
    });
    $("composer-send").addEventListener("click", sendComposer);
  }

  // ---- 启动 ----
  async function boot() {
    bindStaticEvents();
    try {
      const r = await request("ui/initialize", {
        protocolVersion: PROTOCOL_VERSION,
        appInfo: { name: "IMA Workbench", version: APP_VERSION },
        clientInfo: { name: "IMA Workbench", version: APP_VERSION },
        appCapabilities: { availableDisplayModes: ["fullscreen"] },
        capabilities: {},
      }, 9000);
      hostCapabilities = r?.hostCapabilities || {};
      post({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    } catch (e) {
      showBanner(`无法连接宿主：${e.message || e}。请在 Qoder 会话中打开该插件；直接打开 HTML 无法连接宿主。`);
      render();
      return;
    }
    await refreshState({ reload: true });
  }

  boot();
})();
