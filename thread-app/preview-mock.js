/* IMA 工作台 —— 独立预览用的 mock 宿主（只用于 build-preview.mjs 生成的 preview.html，不随插件分发） */
(function () {
  "use strict";

  const THEME = new URLSearchParams(location.search).get("theme") === "dark" ? "dark" : "light";
  const T = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h || 0, mi || 0, 0).getTime();

  const notebooks = [
    { folderId: "nb-work", name: "工作笔记", noteCount: 3, folderType: 0 },
    { folderId: "nb-idea", name: "产品灵感", noteCount: 2, folderType: 0 },
    { folderId: "nb-uncat", name: "未分类", noteCount: 1, folderType: 2 },
  ];

  const noteContents = {
    n1: "# Q4 紧固件出口市场观察\n\n- 北美渠道商库存回落至 6 周水平，补库窗口临近\n- 锌镍镀层 T 型螺栓询盘环比 +18%\n- 关注：反倾销税率更新与海运附加费\n\n后续动作：整理 12 月重点客户跟进清单，安排节前寄样。",
    n2: "# 客户背景调查清单（模板）\n\n1. 公司注册信息与经营状态\n2. 主营产品与下游行业\n3. 近一年采购记录与频次\n4. 风险项：诉讼、制裁、负面舆情\n\n> 每项结论都要附上来源链接与抓取日期。",
    n3: "# T 型螺栓常见规格对照\n\n规格 M8×25：槽口 8，碳钢镀锌\n规格 M10×30：槽口 10，合金钢镀锌\n规格 M12×40：槽口 12，不锈钢 304\n\n热浸镀锌适合户外支架系统，锌层厚度按客户标准执行。",
    n4: "# 知识库问答的提示词草稿\n\n请先在我方知识库中检索相关条目，再用要点回答；引用条目标题，不要编造数字。\n\n若原文无法读取，请说明原因并给出可替代的检索路径。",
    n5: "# 展会跟进记录 2026-11\n\n- 德国客户 A：关注 T 型螺栓 M10 系列，已发目录\n- 中东客户 B：需要热浸镀锌槽钢配件报价\n- 跟进节点：12 月第一周逐一回访",
    n6: "# 订阅知识库使用笔记\n\n订阅知识库里的文件原文只能在 ima 客户端里查看，接口会返回 220030。\n\n在工作台里可以看条目列表和搜索结果片段。",
  };

  let nextNoteSeq = 10;
  let nextMediaSeq = 100;
  let nextUploadSeq = 0;
  const uploads = new Map();

  let notes = [
    { noteId: "n1", title: "Q4 紧固件出口市场观察", folderId: "nb-work", folderName: "工作笔记", createTime: T(2026, 10, 8, 9, 12), modifyTime: T(2026, 12, 22, 15, 40) },
    { noteId: "n2", title: "客户背景调查清单（模板）", folderId: "nb-work", folderName: "工作笔记", createTime: T(2026, 9, 2, 11, 5), modifyTime: T(2026, 12, 19, 10, 22) },
    { noteId: "n3", title: "T 型螺栓常见规格对照", folderId: "nb-work", folderName: "工作笔记", createTime: T(2026, 8, 15, 14, 30), modifyTime: T(2026, 12, 12, 17, 8) },
    { noteId: "n4", title: "知识库问答的提示词草稿", folderId: "nb-idea", folderName: "产品灵感", createTime: T(2026, 11, 3, 10, 45), modifyTime: T(2026, 12, 20, 9, 5) },
    { noteId: "n5", title: "展会跟进记录 2026-11", folderId: "nb-idea", folderName: "产品灵感", createTime: T(2026, 11, 20, 18, 2), modifyTime: T(2026, 12, 1, 8, 50) },
    { noteId: "n6", title: "订阅知识库使用笔记", folderId: "", folderName: "未分类", createTime: T(2026, 12, 10, 20, 15), modifyTime: T(2026, 12, 18, 21, 33) },
  ];

  function noteSummary(note) {
    const text = String(noteContents[note.noteId] || "").replace(/^#\s+[^\n]*\n*/, "").replace(/\s+/g, " ").trim();
    return text.slice(0, 120);
  }
  function noteOut(n) {
    return {
      noteId: n.noteId, title: n.title, summary: noteSummary(n),
      createTime: n.createTime, modifyTime: n.modifyTime,
      folderId: n.folderId || "", folderName: n.folderName || "未分类",
    };
  }

  const kbDefs = [
    { id: "kb-personal", name: "knowledge", description: "个人测试知识库", contentCount: 1, memberCount: 1, creator: "我", roleType: "创建者", baseType: "个人知识库", canAdd: true },
    { id: "kb-share", name: "lqhd", description: "团队共享资料", contentCount: 4, memberCount: 3, creator: "我", roleType: "创建者", baseType: "共享知识库", canAdd: true },
    { id: "kb-sub", name: "英语学习笔记", description: "订阅的英语学习资料", contentCount: 2148, memberCount: 5, creator: "ima官方", roleType: "普通成员", baseType: "我加入的订阅知识库", canAdd: false },
  ];

  const m = (mediaId, title, mediaType, isFolder, parentFolderId) => ({ mediaId, title, mediaType, isFolder: Boolean(isFolder), parentFolderId });
  const kbTree = {
    "kb-personal": {
      "": { path: [{ folderId: "kb-personal", name: "knowledge" }], items: [m("p-readme", "README.md", 7, false, "kb-personal")] },
    },
    "kb-share": {
      "": {
        path: [{ folderId: "kb-share", name: "lqhd" }],
        items: [
          m("f-oral", "口语短句", 99, true, "kb-share"),
          m("f-news", "双语新闻", 99, true, "kb-share"),
          m("s-welcome", "欢迎使用共享知识库", 11, false, "kb-share"),
        ],
      },
      "f-oral": {
        path: [{ folderId: "kb-share", name: "lqhd" }, { folderId: "f-oral", name: "口语短句" }],
        items: [
          m("m-oral-1", "20250126200458_Got-the-job-I-wanted.md", 7, false, "f-oral"),
          m("m-oral-2", "20250203112233_How-is-it-going.md", 7, false, "f-oral"),
        ],
      },
      "f-news": {
        path: [{ folderId: "kb-share", name: "lqhd" }, { folderId: "f-news", name: "双语新闻" }],
        items: [
          m("m-news-1", "20250210093000_Bilingual-News-Digest.md", 7, false, "f-news"),
          m("m-news-pdf", "全球要闻周报.pdf", 1, false, "f-news"),
        ],
      },
    },
    "kb-sub": {
      "": { path: [{ folderId: "kb-sub", name: "英语学习笔记" }], items: [m("sub-1", "每日英语听力精选（订阅）", 7, false, "kb-sub")] },
    },
  };

  const mediaPreviews = {
    "p-readme": {
      kind: "text", contentType: "text/markdown", truncated: false,
      text: "# knowledge\n\n个人测试知识库。\n\n- 支持 md / pdf / docx / pptx / xlsx 等文件\n- 同名文件选择「保留两者」时会自动追加时间戳\n- 订阅知识库的文件原文仅支持在 ima 客户端查看",
    },
    "s-welcome": { kind: "note", noteId: "n4", content: noteContents.n4 },
    "m-oral-1": {
      kind: "text", contentType: "text/markdown", truncated: false,
      text: "## Got the job I wanted\n\nI got the job I wanted. The interview went really well and I heard back the next day.\n\nKey phrases:\n- hear back from someone: 收到某人的回复\n- land a job: 拿到一份工作\n\nExample: She landed a job at a trading company in Ningbo.",
    },
    "m-oral-2": {
      kind: "text", contentType: "text/markdown", truncated: false,
      text: "## How is it going?\n\n\"How is it going?\" is a casual way to ask how someone is doing.\n\n- A: Hey, how is it going?\n- B: Pretty good, thanks. Busy week at work.\n\nNote: 用于熟人之间的轻松问候，回答可以简短。",
    },
    "m-news-1": {
      kind: "text", contentType: "text/markdown", truncated: true,
      text: "## Bilingual News Digest\n\nGlobal shipping rates rose for a third straight week as carriers adjusted capacity ahead of the holiday season.\n\n全球运价连续第三周上涨，承运人在假期前调整运力。\n\nManufacturers in Southeast Asia reported stronger orders for fastening systems used in solar mounting structures.\n\n东南亚制造商报告称，用于光伏支架系统的紧固件订单走强。\n\n（内容较长，已截断显示前部分）",
    },
    "m-news-pdf": { kind: "binary", contentType: "application/pdf", size: 482133 },
  };

  function findKbItem(kbId, mediaId) {
    const tree = kbTree[kbId];
    if (!tree) return null;
    for (const folder of Object.keys(tree)) {
      const hit = tree[folder].items.find((it) => it.mediaId === mediaId);
      if (hit) return hit;
    }
    return null;
  }

  function locateKbOf(mediaId) {
    for (const kbId of Object.keys(kbTree)) {
      const item = findKbItem(kbId, mediaId);
      if (item) return { kbId, item };
    }
    return null;
  }

  function guessMediaType(name) {
    const ext = (String(name).match(/\.([^.]+)$/) || [])[1] || "";
    const map = { pdf: 1, doc: 3, docx: 3, ppt: 4, pptx: 4, xls: 5, xlsx: 5, csv: 5, md: 7, markdown: 7, png: 9, jpg: 9, jpeg: 9, webp: 9, txt: 13, html: 20, epub: 21, xmind: 14, mp3: 15, m4a: 15, wav: 15 };
    return map[ext.toLowerCase()] || 13;
  }

  function tsName(name) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const dot = name.lastIndexOf(".");
    return dot > 0 ? `${name.slice(0, dot)}_${stamp}${name.slice(dot)}` : `${name}_${stamp}`;
  }

  function ok(id, structured) {
    const text = JSON.stringify(structured);
    respond({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent: structured } });
  }
  function fail(id, message) {
    respond({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: message }] } });
  }
  function respond(payload) {
    setTimeout(() => window.postMessage(payload, "*"), 40 + Math.floor(Math.random() * 120));
  }

  // 预览宿主日志（右下角浮层，展示 ui/message 与 update-model-context）
  window.__PREVIEW_SENT__ = [];
  const logEl = document.createElement("div");
  logEl.id = "preview-host-log";
  logEl.innerHTML = '<div class="phl-title">预览宿主 · 已发送到会话</div><div class="phl-body">（尚未发送）</div>';
  const logStyle = document.createElement("style");
  logStyle.textContent = `
    #preview-host-log{position:fixed;right:14px;top:64px;z-index:9999;width:320px;max-width:calc(100vw - 28px);
      background:rgba(20,24,34,.92);color:#dfe6f5;border:1px solid rgba(140,170,255,.35);border-radius:10px;
      padding:10px 12px;font:12px/1.5 "Segoe UI",system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35);
      pointer-events:none;max-height:46vh;overflow:hidden}
    #preview-host-log .phl-title{font-weight:600;margin-bottom:4px;color:#9db8ff}
    #preview-host-log .phl-item{padding:4px 0;border-top:1px dashed rgba(140,170,255,.25);white-space:pre-wrap;word-break:break-all}
    #preview-host-log .phl-item:first-child{border-top:none}
    #preview-host-log .phl-muted{opacity:.75}
  `;
  function renderLog() {
    const body = logEl.querySelector(".phl-body");
    const items = window.__PREVIEW_SENT__.slice(-4).reverse();
    body.innerHTML = items.length
      ? items.map((it) => `<div class="phl-item${it.kind === "context" ? " phl-muted" : ""}">${it.text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]))}</div>`).join("")
      : "（尚未发送）";
  }

  const credentialState = {
    configured: true,
    source: "~/.mskit/.env",
    envFile: "C:\\Users\\demo\\.mskit\\.env",
    envFileExists: true,
    envOverride: false,
    clientIdMasked: "demo********-id1",
    apiKeyMasked: "demo********key1",
    clientIdMissing: false,
    apiKeyMissing: false,
  };

  function maskCred(s) {
    return s.length <= 8 ? "*".repeat(s.length) : `${s.slice(0, 4)}********${s.slice(-4)}`;
  }

  function handleTool(msg, name, args) {
    const id = msg.id;
    try {
      switch (name) {
        case "ima_workbench_state": {
          ok(id, {
            configured: true, error: "", credentialSource: credentialState.source, credential: { ...credentialState },
            notebooks, knowledgeBases: kbDefs, recentNotes: notes.slice(0, 3).map(noteOut),
          });
          return;
        }
        case "ima_save_credentials": {
          const clientId = String(args.clientId || "").trim();
          const apiKey = String(args.apiKey || "").trim();
          if (!clientId && !apiKey) return fail(id, "请填写 Client ID 或 API Key");
          if (clientId) { credentialState.clientIdMasked = maskCred(clientId); credentialState.clientIdMissing = false; }
          if (apiKey) { credentialState.apiKeyMasked = maskCred(apiKey); credentialState.apiKeyMissing = false; }
          credentialState.configured = true;
          credentialState.source = "~/.mskit/.env";
          credentialState.envFileExists = true;
          ok(id, { path: credentialState.envFile, credential: { ...credentialState } });
          return;
        }
        case "ima_list_notes": {
          const limit = Number(args.limit) || 20;
          const offset = Number(args.cursor) || 0;
          let list = notes.slice();
          if (args.folderId) list = list.filter((n) => n.folderId === args.folderId);
          list.sort((a, b) => (Number(args.sortType) === 1 ? a.modifyTime - b.modifyTime : b.modifyTime - a.modifyTime));
          const page = list.slice(offset, offset + limit).map(noteOut);
          const next = offset + limit < list.length ? String(offset + limit) : "";
          ok(id, { notes: page, hasMore: Boolean(next), nextCursor: next });
          return;
        }
        case "ima_search_notes": {
          const q = String(args.query || "").trim().toLowerCase();
          const type = Number(args.searchType) || 0;
          const start = Number(args.start) || 0;
          const end = Number(args.end) || start + 20;
          const match = [];
          for (const n of notes) {
            const content = String(noteContents[n.noteId] || "");
            if (type === 0) {
              if (!n.title.toLowerCase().includes(q)) continue;
              const hi = n.title.replace(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "ig"), "<em>$1</em>");
              match.push({ ...noteOut(n), highlight: hi });
            } else {
              if (!content.toLowerCase().includes(q) || n.title.toLowerCase().includes(q)) continue;
              const idx = content.toLowerCase().indexOf(q);
              const snippet = content.slice(Math.max(0, idx - 24), idx + q.length + 48).replace(/\s+/g, " ");
              match.push({ ...noteOut(n), summary: snippet, highlight: n.title });
            }
          }
          const page = match.slice(start, end);
          const more = end < match.length;
          ok(id, { notes: page, hasMore: more, nextStart: more ? end : null });
          return;
        }
        case "ima_get_note": {
          const n = notes.find((x) => x.noteId === args.noteId);
          if (!n) return fail(id, "笔记不存在");
          ok(id, { noteId: n.noteId, content: noteContents[n.noteId] || "" });
          return;
        }
        case "ima_create_note": {
          const title = String(args.title || "").trim();
          if (!title) return fail(id, "标题不能为空");
          const folderId = args.folderId || "";
          const folder = notebooks.find((f) => f.folderId === folderId);
          const folderName = folderId ? (folder?.name || "") : "未分类";
          const noteId = `n${++nextNoteSeq}`;
          const now = Date.now();
          noteContents[noteId] = `# ${title}${args.content ? `\n\n${args.content}` : ""}`;
          notes.unshift({ noteId, title, folderId, folderName, createTime: now, modifyTime: now });
          if (folder && folder.folderType === 0) folder.noteCount = (folder.noteCount || 0) + 1;
          ok(id, { noteId, title });
          return;
        }
        case "ima_append_note": {
          const n = notes.find((x) => x.noteId === args.noteId);
          if (!n) return fail(id, "笔记不存在");
          noteContents[n.noteId] = `${noteContents[n.noteId] || ""}\n\n${args.content}`;
          n.modifyTime = Date.now();
          ok(id, { noteId: n.noteId });
          return;
        }
        case "ima_list_knowledge_bases": {
          const q = String(args.query || "").trim().toLowerCase();
          const list = kbDefs.filter((k) => !q || k.name.toLowerCase().includes(q));
          ok(id, { items: list, addable: kbDefs.filter((k) => k.canAdd).map((k) => k.id) });
          return;
        }
        case "ima_list_knowledge": {
          const kb = kbDefs.find((k) => k.id === args.knowledgeBaseId);
          if (!kb) return fail(id, "知识库不存在");
          const tree = kbTree[kb.id] || {};
          const node = tree[args.folderId || ""];
          ok(id, {
            knowledgeBaseId: kb.id, folderId: args.folderId || "",
            path: node ? node.path : [{ folderId: kb.id, name: kb.name }],
            items: node ? node.items : [],
            hasMore: false, nextCursor: "",
          });
          return;
        }
        case "ima_search_knowledge": {
          const kb = kbDefs.find((k) => k.id === args.knowledgeBaseId);
          if (!kb) return fail(id, "知识库不存在");
          const q = String(args.query || "").trim().toLowerCase();
          const tree = kbTree[kb.id] || {};
          const all = [];
          for (const folder of Object.keys(tree)) all.push(...tree[folder].items);
          const hits = all.filter((it) => it.title.toLowerCase().includes(q)).map((it) => {
            const esc = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return { ...it, highlight: it.title.replace(new RegExp(`(${esc})`, "ig"), "<em>$1</em>") };
          });
          ok(id, { knowledgeBaseId: kb.id, query: q, items: hits, hasMore: false, nextCursor: "" });
          return;
        }
        case "ima_read_media": {
          const mediaId = args.mediaId;
          if (mediaId === "sub-1") {
            return fail(id, "没有权限通过skill获取订阅知识库的文件，请前往ima客户端尝试（code 220030）");
          }
          const preview = mediaPreviews[mediaId];
          if (!preview) return fail(id, "未找到该条目（预览数据中没有对应内容）");
          if (preview.kind === "note") {
            const content = noteContents[preview.noteId] || "";
            return ok(id, { ...preview, content });
          }
          ok(id, { mediaType: 7, ...preview });
          return;
        }
        case "ima_add_note_to_kb": {
          const kb = kbDefs.find((k) => k.id === args.knowledgeBaseId);
          if (!kb) return fail(id, "知识库不存在");
          if (!kb.canAdd) return fail(id, "该知识库不支持添加内容");
          const n = notes.find((x) => x.noteId === args.noteId);
          const title = String(args.title || n?.title || "笔记");
          const mediaId = `m-note-${++nextMediaSeq}`;
          const root = kbTree[kb.id]?.[""];
          if (root) root.items.unshift(m(mediaId, title, 11, false, kb.id));
          mediaPreviews[mediaId] = { kind: "note", noteId: args.noteId, content: noteContents[args.noteId] || "" };
          kb.contentCount += 1;
          ok(id, { mediaId, title });
          return;
        }
        case "ima_add_urls": {
          const kb = kbDefs.find((k) => k.id === args.knowledgeBaseId);
          if (!kb) return fail(id, "知识库不存在");
          const results = [];
          for (const url of args.urls || []) {
            const good = !/bad/i.test(url);
            if (good) {
              const root = kbTree[kb.id]?.[args.folderId || ""];
              const mediaId = `m-url-${++nextMediaSeq}`;
              if (root) root.items.unshift(m(mediaId, url.replace(/^https?:\/\//, "").slice(0, 60), 2, false, args.folderId || kb.id));
              kb.contentCount += 1;
            }
            results.push({ url, retCode: good ? 0 : -1, ok: good });
          }
          const succeeded = results.filter((r) => r.ok).length;
          ok(id, { results, succeeded, failed: results.length - succeeded });
          return;
        }
        case "ima_upload_chunk": {
          const raw = String(args.data || "");
          const pad = raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0;
          const bytes = Math.floor((raw.length * 3) / 4) - pad;
          const prev = uploads.get(args.uploadId) || { received: 0 };
          const received = Math.max(prev.received, Number(args.offset) + bytes);
          uploads.set(args.uploadId, { name: args.name, size: Number(args.size), contentType: args.contentType || "", received, complete: Boolean(args.last) });
          ok(id, { uploadId: args.uploadId, received, size: Number(args.size), complete: Boolean(args.last) });
          return;
        }
        case "ima_upload_commit": {
          const up = uploads.get(args.uploadId);
          if (!up) return fail(id, "上传会话不存在或已过期");
          const kb = kbDefs.find((k) => k.id === args.knowledgeBaseId);
          if (!kb) return fail(id, "知识库不存在");
          const folderId = args.folderId || "";
          const root = kbTree[kb.id]?.[folderId];
          const existing = (root ? root.items : []).map((it) => it.title.toLowerCase());
          const repeated = existing.includes(String(up.name).toLowerCase());
          const mediaType = guessMediaType(up.name);
          if (repeated && args.onRepeated !== "keep") {
            ok(id, { status: "needsConfirm", repeated: true, fileName: up.name, mediaType });
            return;
          }
          const finalName = repeated ? tsName(up.name) : up.name;
          const mediaId = `m-up-${++nextMediaSeq}`;
          if (root) root.items.unshift(m(mediaId, finalName, mediaType, false, folderId || kb.id));
          kb.contentCount += 1;
          mediaPreviews[mediaId] = {
            kind: "text", contentType: "text/plain", truncated: false,
            text: `（预览模式）已上传文件：${finalName}\n大小：${up.size} 字节\n类型：${mediaType}\n同名处理：${repeated ? "保留两者（自动重命名）" : "无重名"}`,
          };
          uploads.delete(args.uploadId);
          ok(id, { status: "done", fileName: finalName, originalName: up.name, renamed: repeated, mediaId, mediaType, size: up.size });
          return;
        }
        case "ima_upload_abort": {
          uploads.delete(args.uploadId);
          ok(id, { aborted: true });
          return;
        }
        default:
          fail(id, `未知工具：${name}`);
      }
    } catch (err) {
      fail(id, err.message || "mock 错误");
    }
  }

  function handle(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.method === "ui/initialize") {
      respond({
        jsonrpc: "2.0", id: msg.id,
        result: {
          protocolVersion: "2026-01-26",
          hostCapabilities: { message: true, updateModelContext: true },
          hostContext: { theme: THEME },
        },
      });
      return;
    }
    if (msg.method === "ui/update-model-context") {
      const text = (msg.params?.content || []).map((c) => c.text).join("\n");
      window.__PREVIEW_SENT__.push({ kind: "context", text: `【上下文】${text}` });
      renderLog();
      respond({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "ui/message") {
      const text = (msg.params?.content || []).map((c) => c.text).join("\n");
      window.__PREVIEW_SENT__.push({ kind: "message", text });
      renderLog();
      respond({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "tools/call") {
      handleTool(msg, msg.params?.name, msg.params?.arguments || {});
      return;
    }
    if (msg.id !== undefined) respond({ jsonrpc: "2.0", id: msg.id, result: {} });
  }

  window.__IMA_PREVIEW__ = { send: handle };

  function mountLog() {
    document.head.appendChild(logStyle);
    document.body.appendChild(logEl);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountLog);
  else mountLog();
})();
