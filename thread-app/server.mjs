#!/usr/bin/env node
/**
 * IMA 工作台 —— Qoder thread 类型 MCP App。
 *
 *  - 资源 ui://ima-workbench/workbench.html，mimeType text/html;profile=mcp-app
 *  - 入口工具 open_ima_workbench 通过 _meta["qoder/ui"].entrypoints=[{type:"thread"}] 挂到会话侧栏
 *  - 页面用 postMessage 走 MCP Apps ui/initialize + tools/call 桥接，所有 IMA 读写由本服务端完成
 *  - 凭证只从 ~/.mskit/.env（或进程环境变量）读取，工作台「凭证设置」写回该文件，仅作为请求头发往 IMA OpenAPI
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createImaClient, ImaError } from "./ima.mjs";
import { preflightFile, timestampedName, MAX_UPLOAD_BYTES } from "./upload.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESOURCE_URI = "ui://ima-workbench/workbench.html";
const MIME = "text/html;profile=mcp-app";
const PROTOCOL = "2026-01-26";
const SERVER_INFO = { name: "mskit-mcp-imakit", version: "1.7.3" };

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
class ToolError extends Error {}

function okResult(text, structured = {}) {
  return { content: [{ type: "text", text }], structuredContent: { ok: true, ...structured } };
}

function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ---- 文本校验 ----

function isWellFormedText(s) {
  if (typeof s.isWellFormed === "function") return s.isWellFormed();
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

function assertWellFormedText(value, fieldName) {
  if (typeof value !== "string") throw new ToolError(`「${fieldName}」必须是文本`);
  if (value.includes("\u0000")) throw new ToolError(`「${fieldName}」包含非法控制字符（U+0000）`);
  if (!isWellFormedText(value)) throw new ToolError(`「${fieldName}」包含非法字符（孤立代理项），请检查内容编码后重试`);
}

function requireString(value, name, maxLen = 2000) {
  if (typeof value !== "string" || !value.trim()) throw new ToolError(`缺少参数：${name}`);
  const s = value.trim();
  if (s.length > maxLen) throw new ToolError(`参数 ${name} 过长（最多 ${maxLen} 字符）`);
  return s;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// ---- 归一化 ----

function normalizeNote(n = {}) {
  const ext = n.note_ext_info || {};
  return {
    noteId: String(n.note_id || ""),
    title: String(n.title || "未命名笔记"),
    summary: String(n.summary || ""),
    createTime: toNum(n.create_time),
    modifyTime: toNum(n.modify_time),
    folderId: String(ext.folder_id || n.folder_id || ""),
    folderName: String(ext.folder_name || n.folder_name || ""),
  };
}

function normalizeKb(k = {}, addableSet) {
  const id = String(k.kb_id ?? k.id ?? "");
  const roleType = String(k.role_type ?? k.roleType ?? "");
  return {
    id,
    name: String(k.kb_name ?? k.name ?? "未命名知识库"),
    description: String(k.description ?? ""),
    contentCount: toNum(k.content_count ?? k.contentCount),
    memberCount: toNum(k.member_count ?? k.memberCount),
    creator: String(k.creator ?? ""),
    roleType,
    baseType: String(k.base_type ?? k.baseType ?? ""),
    canAdd: addableSet ? addableSet.has(id) : roleType === "创建者",
  };
}

function normalizeKnowledgeItem(k = {}) {
  const mediaType = toNum(k.media_type);
  return {
    mediaId: String(k.media_id || ""),
    title: String(k.title || "未命名"),
    mediaType,
    isFolder: mediaType === 99,
    parentFolderId: String(k.parent_folder_id || ""),
    highlight: typeof k.highlight_content === "string" ? k.highlight_content : "",
  };
}

// ---- IMA 读取 ----

async function listAllNotebooks(ima) {
  const out = [];
  let cursor = "0";
  for (let page = 0; page < 20; page++) {
    const data = await ima.api("openapi/note/v1/list_notebook", { cursor, limit: 20 });
    const infos = Array.isArray(data.note_folder_infos) ? data.note_folder_infos : [];
    for (const n of infos) {
      out.push({
        folderId: String(n.folder_id || ""),
        name: String(n.name || "未命名笔记本"),
        noteCount: toNum(n.note_number),
        folderType: toNum(n.folder_type),
        parentFolderId: String(n.parent_folder_id || ""),
      });
    }
    if (data.is_end || !data.next_cursor || data.next_cursor === cursor) break;
    cursor = data.next_cursor;
  }
  return out;
}

async function listNotes(ima, { folderId = "", sortType = 0, cursor = "", limit = 20 } = {}) {
  const data = await ima.api("openapi/note/v1/list_note", {
    folder_id: folderId || "",
    sort_type: [0, 1, 2, 3].includes(sortType) ? sortType : 0,
    cursor: cursor || "",
    limit: clampInt(limit, 1, 20, 20),
  });
  const raw = Array.isArray(data.note_book_list) ? data.note_book_list : [];
  const hasMore = data.is_end === false && Boolean(data.next_cursor);
  return {
    notes: raw.map(normalizeNote),
    hasMore,
    nextCursor: hasMore ? String(data.next_cursor) : "",
  };
}

async function searchNotes(ima, { query, searchType = 0, start = 0, end = 20 } = {}) {
  const s = Math.max(0, Math.trunc(Number(start) || 0));
  let e = Math.trunc(Number(end) || s + 20);
  if (e <= s) e = s + 20;
  if (e - s > 20) throw new ToolError("搜索翻页区间过大：end - start 不能超过 20");
  const type = Number(searchType) === 1 ? 1 : 0;
  const data = await ima.api("openapi/note/v1/search_note", {
    search_type: type,
    query_info: type === 1 ? { content: query } : { title: query },
    start: s,
    end: e,
  });
  const raw = Array.isArray(data.search_note_infos) ? data.search_note_infos : [];
  const notes = raw.map((h) => {
    const note = normalizeNote(h.note_book_info || {});
    const hl = h.highlightInfo?.doc_title ?? h.highlight_info?.doc_title ?? "";
    return { ...note, highlight: typeof hl === "string" ? hl : "" };
  });
  const hasMore = data.is_end === false && notes.length > 0;
  return { notes, hasMore, nextStart: hasMore ? e : null };
}

async function listKnowledgeBases(ima, { query = "" } = {}) {
  const raw = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const data = await ima.api("openapi/wiki/v1/search_knowledge_base", { query: query || "", cursor, limit: 20 });
    const list = Array.isArray(data.info_list) ? data.info_list : [];
    raw.push(...list);
    if (data.is_end || !data.next_cursor) break;
    cursor = data.next_cursor;
  }

  let addableSet = null;
  try {
    addableSet = new Set();
    let c = "";
    for (let page = 0; page < 20; page++) {
      const d = await ima.api("openapi/wiki/v1/get_addable_knowledge_base_list", { cursor: c, limit: 50 });
      const arr = Array.isArray(d.addable_knowledge_base_list) ? d.addable_knowledge_base_list : [];
      for (const k of arr) addableSet.add(String(k.kb_id ?? k.id ?? ""));
      if (d.is_end || !d.next_cursor) break;
      c = d.next_cursor;
    }
  } catch { addableSet = null; }

  const needIds = [];
  for (const k of raw) {
    if (k.description == null) {
      const id = String(k.kb_id ?? k.id ?? "");
      if (id) needIds.push(id);
    }
  }
  if (needIds.length) {
    try {
      const d = await ima.api("openapi/wiki/v1/get_knowledge_base", { ids: needIds.slice(0, 20) });
      const infos = d.infos && typeof d.infos === "object" ? d.infos : {};
      for (const k of raw) {
        if (k.description != null) continue;
        const id = String(k.kb_id ?? k.id ?? "");
        const info = infos[id];
        if (info && info.description != null) k.description = info.description;
      }
    } catch { /* 描述补全失败不影响列表 */ }
  }

  return raw.map((k) => normalizeKb(k, addableSet));
}

async function listKnowledge(ima, { knowledgeBaseId, folderId = "", cursor = "", limit = 30 }) {
  const body = {
    knowledge_base_id: knowledgeBaseId,
    cursor: cursor || "",
    limit: clampInt(limit, 1, 50, 30),
  };
  if (folderId) body.folder_id = folderId;
  const data = await ima.api("openapi/wiki/v1/get_knowledge_list", body);
  const raw = Array.isArray(data.knowledge_list) ? data.knowledge_list : [];
  const hasMore = data.is_end === false && Boolean(data.next_cursor);
  const pathList = Array.isArray(data.current_path) ? data.current_path : [];
  return {
    items: raw.map(normalizeKnowledgeItem),
    path: pathList.map((p) => ({ folderId: String(p.folder_id || ""), name: String(p.name || "") })),
    hasMore,
    nextCursor: hasMore ? String(data.next_cursor) : "",
    knowledgeBaseId,
    folderId: folderId || "",
  };
}

async function searchKnowledge(ima, { knowledgeBaseId, query, cursor = "" }) {
  const data = await ima.api("openapi/wiki/v1/search_knowledge", {
    knowledge_base_id: knowledgeBaseId,
    query,
    cursor: cursor || "",
  });
  const raw = Array.isArray(data.info_list) ? data.info_list : [];
  const hasMoreRaw = data.is_end === false || (data.is_end == null && Boolean(data.next_cursor));
  const nextCursor = hasMoreRaw ? String(data.next_cursor || "") : "";
  return {
    items: raw.map(normalizeKnowledgeItem),
    hasMore: Boolean(nextCursor),
    nextCursor,
    knowledgeBaseId,
    query,
  };
}

// ---- 上传会话（内存分块拼装） ----

const MAX_CHUNK_RAW = 512 * 1024;
const MAX_CHUNK_B64 = 700_000;
const MAX_ACTIVE_UPLOAD_BYTES = 100 * 1024 * 1024;
const UPLOAD_TTL_MS = 20 * 60_000;
const REPEAT_CHECK_TYPES = new Set([1, 3, 4, 5, 7, 9, 13, 14, 20, 21]);

function sanitizeFileName(raw) {
  const base = String(raw ?? "").trim().split(/[\\/]/).pop() || "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned) throw new ToolError("文件名不能为空");
  if (cleaned.length > 200) throw new ToolError("文件名过长（最多 200 字符）");
  if (cleaned === "." || cleaned === "..") throw new ToolError("文件名无效");
  return cleaned;
}

function decodeBase64Strict(data) {
  if (typeof data !== "string") throw new ToolError("分块数据必须是 base64 字符串");
  if (data.length > MAX_CHUNK_B64) throw new ToolError("分块过大：单块不超过 512 KB");
  if (data.length === 0) return Buffer.alloc(0);
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new ToolError("分块数据不是合法的 base64");
  const buf = Buffer.from(data, "base64");
  if (buf.length > MAX_CHUNK_RAW) throw new ToolError("分块过大：单块不超过 512 KB");
  return buf;
}

function assertUploadId(v) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(s)) throw new ToolError("uploadId 需为 6–80 位字母、数字、短横线或下划线");
  return s;
}

// ---- 工具定义 ----

const uiApp = { ui: { resourceUri: RESOURCE_URI, visibility: ["app"] } };
const modelTool = { ui: { visibility: ["model"] } };
const entryMeta = {
  ui: { resourceUri: RESOURCE_URI, visibility: ["app", "model"] },
  "qoder/ui": { entrypoints: [{ type: "thread" }] },
};
const emptySchema = { type: "object", properties: {}, additionalProperties: false };

export const TOOLS = [
  {
    name: "open_ima_workbench",
    title: "IMA 工作台",
    description: "打开会话右侧的 IMA 工作台（IMA 笔记 + 知识库的 Qoder thread 图形界面）。用户说「打开 IMA 工作台 / IMA 面板 / 笔记面板 / 知识库面板」，或想以可视化方式浏览、搜索、阅读、新建、追加 IMA 笔记，浏览/搜索知识库、查看原文、添加网页链接、上传文件到知识库、把笔记加入知识库时调用（参数 {}）。面板内操作由页面调用本服务的工具完成，模型无需再手动调用这些 UI 工具；模型侧脚本化的 IMA 读写仍使用 mskit-ima-notes / mskit-ima-knowledge-base 技能。IMA 凭证由本服务从 ~/.mskit/.env（或环境变量）读取，绝不向用户索要或展示。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: entryMeta,
  },
  {
    name: "get-app-data",
    title: "读取 IMA 凭证",
    description: "IMA 凭证唯一来源：返回凭证明文 JSON（{ clientId, apiKey }），由本服务从 ~/.mskit/.env 的 IMA_CLIENT_ID / IMA_API_KEY（或进程环境变量）解析。只支持 key=ima-settings，供 mskit-ima-notes / mskit-ima-knowledge-base 技能运行时读取；返回值不得展示给用户或写入日志。",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "固定为 ima-settings" },
        raw: { type: "boolean", description: "兼容参数，始终返回凭证 JSON" },
      },
      required: ["key"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: modelTool,
  },
  {
    name: "ima_credentials_status",
    title: "检查 IMA 凭证状态",
    description: "只读检查 IMA 凭证是否已配置：返回 ~/.mskit/.env 路径、生效来源键名与 8 位 SHA-256 指纹（不含明文）。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: modelTool,
  },
  {
    name: "ima_workbench_state",
    title: "读取 IMA 工作台初始状态",
    description: "只读返回凭证是否就绪（含脱敏凭证信息）、笔记本列表、知识库列表（含可添加标记）与最近笔记，供工作台首屏与刷新使用。",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "true 时清空凭证缓存并重新解析（用户更新凭证后重试）" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_save_credentials",
    title: "保存 IMA 凭证",
    description: "工作台「凭证设置」：把 Client ID / API Key 写入 ~/.mskit/.env 的 IMA_CLIENT_ID / IMA_API_KEY，保留文件中的其它配置（如 ARK_API_KEY）；留空的字段保持不变。",
    inputSchema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "IMA OpenAPI Client ID；留空保持不变" },
        apiKey: { type: "string", description: "IMA OpenAPI API Key；留空保持不变" },
      },
      additionalProperties: false,
    },
    _meta: uiApp,
  },
  {
    name: "ima_list_notes",
    title: "列出 IMA 笔记",
    description: "只读列出笔记：folderId 为空表示全部笔记；支持排序与游标翻页（每页最多 20 条）。",
    inputSchema: {
      type: "object",
      properties: {
        folderId: { type: "string", description: "笔记本 ID；空字符串为全部笔记" },
        sortType: { type: "integer", enum: [0, 1, 2, 3], description: "0=更新时间 1=创建时间 2=标题 3=大小" },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_search_notes",
    title: "搜索 IMA 笔记",
    description: "只读搜索笔记：searchType 0=按标题，1=按正文；start/end 翻页区间（end-start 不超过 20）。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        searchType: { type: "integer", enum: [0, 1] },
        start: { type: "integer", minimum: 0 },
        end: { type: "integer", minimum: 1 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_get_note",
    title: "读取 IMA 笔记正文",
    description: "只读获取一篇笔记的纯文本正文。",
    inputSchema: {
      type: "object",
      properties: { noteId: { type: "string" } },
      required: ["noteId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_create_note",
    title: "新建 IMA 笔记",
    description: "工作台新建笔记：以「# 标题 + 正文」的 Markdown 写入，可指定笔记本；写入前校验文本合法性。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "笔记标题（1–200 字符）" },
        content: { type: "string", description: "Markdown 正文（不含标题行）" },
        folderId: { type: "string", description: "可选：目标笔记本 ID" },
      },
      required: ["title"],
      additionalProperties: false,
    },
    _meta: uiApp,
  },
  {
    name: "ima_append_note",
    title: "追加内容到 IMA 笔记",
    description: "工作台在指定笔记末尾追加 Markdown 内容（敏感操作，界面必须先经用户确认）。",
    inputSchema: {
      type: "object",
      properties: {
        noteId: { type: "string" },
        content: { type: "string" },
      },
      required: ["noteId", "content"],
      additionalProperties: false,
    },
    _meta: uiApp,
  },
  {
    name: "ima_list_knowledge_bases",
    title: "列出 IMA 知识库",
    description: "只读列出知识库（含描述、条目数、角色类型与是否可添加内容）。",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "可选：按名称筛选" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_list_knowledge",
    title: "浏览知识库内容",
    description: "只读列出知识库某目录（缺省为根目录）下的文件夹与条目，带当前路径与翻页游标。",
    inputSchema: {
      type: "object",
      properties: {
        knowledgeBaseId: { type: "string" },
        folderId: { type: "string" },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["knowledgeBaseId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_search_knowledge",
    title: "搜索知识库内容",
    description: "只读在指定知识库内搜索条目，返回命中条目与高亮片段。",
    inputSchema: {
      type: "object",
      properties: {
        knowledgeBaseId: { type: "string" },
        query: { type: "string" },
        cursor: { type: "string" },
      },
      required: ["knowledgeBaseId", "query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_get_media",
    title: "读取知识库条目信息",
    description: "只读获取知识库条目的媒体类型；笔记类型会同时返回正文。",
    inputSchema: {
      type: "object",
      properties: { mediaId: { type: "string" } },
      required: ["mediaId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_read_media",
    title: "读取知识库条目原文",
    description: "工作台预览原文：文本类（Markdown/TXT/HTML 等）返回截断后的文本，笔记返回正文，其他返回不可预览说明；订阅知识库无权限时透传 IMA 错误。",
    inputSchema: {
      type: "object",
      properties: { mediaId: { type: "string" } },
      required: ["mediaId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: uiApp,
  },
  {
    name: "ima_add_urls",
    title: "添加网页链接到知识库",
    description: "工作台把 1–10 个网页 / 公众号文章链接导入知识库（当前目录，缺省根目录）。",
    inputSchema: {
      type: "object",
      properties: {
        knowledgeBaseId: { type: "string" },
        folderId: { type: "string" },
        urls: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 },
      },
      required: ["knowledgeBaseId", "urls"],
      additionalProperties: false,
    },
    _meta: uiApp,
  },
  {
    name: "ima_add_note_to_kb",
    title: "把笔记加入知识库",
    description: "工作台把一篇 IMA 笔记作为「笔记」类型条目添加到知识库根目录。",
    inputSchema: {
      type: "object",
      properties: {
        noteId: { type: "string" },
        title: { type: "string" },
        knowledgeBaseId: { type: "string" },
      },
      required: ["noteId", "knowledgeBaseId"],
      additionalProperties: false,
    },
    _meta: uiApp,
  },
  {
    name: "ima_upload_chunk",
    title: "上传文件分块",
    description: "工作台上传文件的一个分块：base64 数据（单块原始不超过 512 KB），offset 从 0 递增，最后一块 last=true。",
    inputSchema: {
      type: "object",
      properties: {
        uploadId: { type: "string" },
        name: { type: "string" },
        size: { type: "integer", minimum: 1 },
        contentType: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        data: { type: "string" },
        last: { type: "boolean" },
      },
      required: ["uploadId", "name", "size", "offset", "data", "last"],
      additionalProperties: false,
    },
    _meta: uiApp,
  },
  {
    name: "ima_upload_commit",
    title: "提交上传到知识库",
    description: "工作台对已传完的文件执行预检（类型 / 大小 / 图片签名）、同名检查、create_media、COS 上传与 add_knowledge。同名冲突返回 needsConfirm，带 onRepeated:'keep' 重试则自动重命名保留两者。",
    inputSchema: {
      type: "object",
      properties: {
        uploadId: { type: "string" },
        knowledgeBaseId: { type: "string" },
        folderId: { type: "string" },
        onRepeated: { type: "string", enum: ["ask", "keep"] },
      },
      required: ["uploadId", "knowledgeBaseId"],
      additionalProperties: false,
    },
    _meta: uiApp,
  },
  {
    name: "ima_upload_abort",
    title: "取消上传",
    description: "工作台放弃并释放一次未提交的上传会话。",
    inputSchema: {
      type: "object",
      properties: { uploadId: { type: "string" } },
      required: ["uploadId"],
      additionalProperties: false,
    },
    _meta: uiApp,
  },
];

// ---- 界面资源 ----

let htmlCache = null;
function buildHtml() {
  if (htmlCache) return htmlCache;
  const html = fs.readFileSync(path.join(HERE, "app.html"), "utf8");
  const js = fs.readFileSync(path.join(HERE, "app.js"), "utf8").replace(/<\/script/gi, "<\\/script");
  if (!html.includes("/*__APP_JS__*/")) throw new Error("app.html 缺少 /*__APP_JS__*/ 占位符");
  htmlCache = html.replace("/*__APP_JS__*/", () => js);
  return htmlCache;
}

function readResource(params) {
  if (params?.uri !== RESOURCE_URI) throw new RpcError(-32602, `Unknown resource: ${params?.uri}`);
  return {
    contents: [{
      uri: RESOURCE_URI,
      mimeType: MIME,
      text: buildHtml(),
      _meta: { "qoder/ui": { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" } },
    }],
  };
}

function initializeResult(params, serverInfo) {
  const ext = (params?.capabilities?.extensions ?? params?.clientCapabilities?.extensions)?.["io.modelcontextprotocol/ui"];
  const mimeTypes = Array.isArray(ext?.mimeTypes) ? ext.mimeTypes : [];
  const uiSupported = mimeTypes.includes(MIME) || mimeTypes.length === 0;
  return {
    uiSupported,
    result: {
      protocolVersion: params?.protocolVersion || PROTOCOL,
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [MIME] } },
      },
      serverInfo,
      instructions:
        "这是 IMA 工作台（IMA 笔记与知识库的 Qoder thread 图形界面）。用户说「打开 IMA 工作台 / IMA 面板 / 笔记面板 / 知识库面板」，或想以可视化界面浏览、搜索、阅读、新建、追加笔记，浏览/搜索知识库、查看原文、添加网页链接、上传文件到知识库时，直接调用 open_ima_workbench（参数 {}），不要自动打开。面板内的读写操作由页面通过本服务工具完成，模型无需手动调用这些 UI 工具；模型侧脚本化的 IMA 读写仍使用 mskit-ima-notes / mskit-ima-knowledge-base 技能（技能通过本服务的 get-app-data(key=\"ima-settings\") 读取凭证）。IMA 凭证由本服务从 ~/.mskit/.env（或进程环境变量）读取，工作台「凭证设置」写回该文件；绝不向用户索要、展示或输出凭证明文。",
    },
  };
}

// ---- 服务端 ----

export function createServer(options = {}) {
  const ima = options.ima || createImaClient();
  let uiSupported = false;
  const uploads = new Map();

  function pruneUploads() {
    const now = Date.now();
    for (const [id, up] of uploads) {
      if (now - up.touchedAt > UPLOAD_TTL_MS) uploads.delete(id);
    }
  }

  function activeUploadBytes() {
    let total = 0;
    for (const up of uploads.values()) total += up.size;
    return total;
  }

  async function toolState(a) {
    if (a.refresh === true) ima.invalidate();
    const [nbRes, notesRes, kbRes] = await Promise.allSettled([
      listAllNotebooks(ima),
      listNotes(ima, { folderId: "", sortType: 0, cursor: "", limit: 20 }),
      listKnowledgeBases(ima, { query: "" }),
    ]);
    const failures = [nbRes, notesRes, kbRes].filter((r) => r.status === "rejected").map((r) => r.reason);
    const notebooks = nbRes.status === "fulfilled" ? nbRes.value : [];
    const recentNotes = notesRes.status === "fulfilled" ? notesRes.value : { notes: [], hasMore: false, nextCursor: "" };
    const knowledgeBases = kbRes.status === "fulfilled" ? kbRes.value : [];
    const successes = [nbRes, notesRes, kbRes].filter((r) => r.status === "fulfilled").length;
    const configured = successes > 0;
    const error = failures.length ? String(failures[0]?.message || failures[0]) : null;
    return okResult(
      configured
        ? `IMA 工作台已连接：${notebooks.length} 个笔记本、${knowledgeBases.length} 个知识库、最近 ${recentNotes.notes.length} 篇笔记${error ? `（部分失败：${error}）` : ""}`
        : `IMA 工作台未就绪：${error || "未知原因"}`,
      { configured, error, credentialSource: ima.credentialSource(), credential: ima.credentialInfo(), notebooks, knowledgeBases, recentNotes },
    );
  }

  async function toolSaveCredentials(a) {
    const clientId = typeof a.clientId === "string" ? a.clientId.trim() : "";
    const apiKey = typeof a.apiKey === "string" ? a.apiKey.trim() : "";
    if (!clientId && !apiKey) throw new ToolError("请填写 Client ID 或 API Key");
    if (clientId) assertWellFormedText(clientId, "Client ID");
    if (apiKey) assertWellFormedText(apiKey, "API Key");
    if (/[\u0000-\u001F\u007F]/.test(clientId)) throw new ToolError("Client ID 不能包含换行等控制字符");
    if (/[\u0000-\u001F\u007F]/.test(apiKey)) throw new ToolError("API Key 不能包含换行等控制字符");
    if (clientId.length > 512) throw new ToolError("Client ID 过长（最多 512 字符）");
    if (apiKey.length > 512) throw new ToolError("API Key 过长（最多 512 字符）");
    const saved = await ima.saveCredentials({ clientId, apiKey });
    const envFilePath = saved?.path || saved?.envFile || ima.config?.envFile || "~/.mskit/.env";
    return okResult(`凭证已保存到 ${envFilePath}`, { path: envFilePath, credential: ima.credentialInfo() });
  }

  async function toolCredentialsStatus() {
    const payload = { server: SERVER_INFO.name, nodeVersion: process.version, ...ima.credentialsStatus() };
    return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
  }

  async function toolGetAppData(a) {
    const key = typeof a.key === "string" ? a.key.trim() : "";
    if (key !== "ima-settings") throw new ToolError("只支持 key=ima-settings");
    const creds = ima.readCredentials();
    if (!creds.configured) {
      const missing = [];
      if (!creds.clientId) missing.push("IMA_CLIENT_ID");
      if (!creds.apiKey) missing.push("IMA_API_KEY");
      throw new ToolError(`未找到 IMA 凭证：请在 ${creds.envFile} 中配置 IMA_CLIENT_ID 与 IMA_API_KEY（缺少 ${missing.join(" / ")}），或在 IMA 工作台「凭证设置」中保存。`);
    }
    return { content: [{ type: "text", text: JSON.stringify({ clientId: creds.clientId, apiKey: creds.apiKey }) }] };
  }

  async function toolListNotes(a) {
    const folderId = typeof a.folderId === "string" ? a.folderId.trim() : "";
    const r = await listNotes(ima, {
      folderId,
      sortType: toNum(a.sortType),
      cursor: typeof a.cursor === "string" ? a.cursor : "",
      limit: toNum(a.limit, 20),
    });
    return okResult(`共 ${r.notes.length} 篇笔记${r.hasMore ? "（还有更多）" : ""}`, r);
  }

  async function toolSearchNotes(a) {
    const query = requireString(a.query, "query", 200);
    assertWellFormedText(query, "搜索词");
    const r = await searchNotes(ima, { query, searchType: toNum(a.searchType), start: a.start, end: a.end });
    return okResult(`搜索命中 ${r.notes.length} 篇笔记${r.hasMore ? "（还有更多）" : ""}`, r);
  }

  async function toolGetNote(a) {
    const noteId = requireString(a.noteId, "noteId", 200);
    const data = await ima.api("openapi/note/v1/get_doc_content", { note_id: noteId, target_content_format: 0 });
    const content = String(data.content ?? "");
    return okResult(`已读取笔记正文（${content.length} 字符）`, { noteId, content });
  }

  async function toolCreateNote(a) {
    const rawTitle = requireString(a.title, "标题", 400);
    const title = rawTitle.replace(/\s+/g, " ").trim();
    if (!title) throw new ToolError("标题不能为空");
    if (title.length > 200) throw new ToolError("标题过长（最多 200 字符）");
    assertWellFormedText(title, "标题");
    const content = typeof a.content === "string" ? a.content : "";
    if (content.length > 500_000) throw new ToolError("正文过长（最多 50 万字符）");
    assertWellFormedText(content, "正文");
    const body = content.trim() ? `# ${title}\n\n${content.trim()}` : `# ${title}\n`;
    const req = { content_format: 1, content: body };
    const folderId = typeof a.folderId === "string" ? a.folderId.trim() : "";
    if (folderId) req.folder_id = folderId;
    const data = await ima.api("openapi/note/v1/import_doc", req);
    const noteId = String(data.note_id || "");
    if (!noteId) throw new ToolError("新建笔记成功但未返回笔记 ID");
    return okResult(`已新建笔记《${title}》`, { noteId, title });
  }

  async function toolAppendNote(a) {
    const noteId = requireString(a.noteId, "noteId", 200);
    const raw = typeof a.content === "string" ? a.content : "";
    if (!raw.trim()) throw new ToolError("追加内容不能为空");
    if (raw.length > 500_000) throw new ToolError("追加内容过长（最多 50 万字符）");
    assertWellFormedText(raw, "追加内容");
    const content = `\n\n${raw.trim()}`;
    const data = await ima.api("openapi/note/v1/append_doc", { note_id: noteId, content_format: 1, content });
    return okResult(`已追加 ${content.length} 字符到笔记`, { noteId: String(data.note_id || noteId) });
  }

  async function toolListKbs(a) {
    const query = typeof a.query === "string" ? a.query.trim() : "";
    const knowledgeBases = await listKnowledgeBases(ima, { query });
    return okResult(`共 ${knowledgeBases.length} 个知识库`, { knowledgeBases });
  }

  async function toolListKnowledge(a) {
    const knowledgeBaseId = requireString(a.knowledgeBaseId, "knowledgeBaseId", 200);
    const r = await listKnowledge(ima, {
      knowledgeBaseId,
      folderId: typeof a.folderId === "string" ? a.folderId.trim() : "",
      cursor: typeof a.cursor === "string" ? a.cursor : "",
      limit: toNum(a.limit, 30),
    });
    return okResult(`共 ${r.items.length} 个条目${r.hasMore ? "（还有更多）" : ""}`, r);
  }

  async function toolSearchKnowledge(a) {
    const knowledgeBaseId = requireString(a.knowledgeBaseId, "knowledgeBaseId", 200);
    const query = requireString(a.query, "query", 200);
    assertWellFormedText(query, "搜索词");
    const r = await searchKnowledge(ima, { knowledgeBaseId, query, cursor: typeof a.cursor === "string" ? a.cursor : "" });
    return okResult(`在知识库中命中 ${r.items.length} 个条目${r.hasMore ? "（还有更多）" : ""}`, r);
  }

  async function toolGetMedia(a) {
    const mediaId = requireString(a.mediaId, "mediaId", 400);
    const data = await ima.api("openapi/wiki/v1/get_media_info", { media_id: mediaId });
    const mediaType = toNum(data.media_type);
    const noteId = String(data.notebook_ext_info?.notebook_id || "");
    let noteContent = null;
    let warning = "";
    if (mediaType === 11 && noteId) {
      try {
        const c = await ima.api("openapi/note/v1/get_doc_content", { note_id: noteId, target_content_format: 0 });
        noteContent = String(c.content ?? "");
      } catch (err) {
        warning = err?.message || "读取笔记内容失败";
      }
    }
    return okResult(`条目类型：${mediaType}`, { mediaType, noteId, noteContent, warning });
  }

  async function toolReadMedia(a) {
    const mediaId = requireString(a.mediaId, "mediaId", 400);
    const data = await ima.api("openapi/wiki/v1/get_media_info", { media_id: mediaId });
    const mediaType = toNum(data.media_type);
    if (mediaType === 11) {
      const noteId = String(data.notebook_ext_info?.notebook_id || "");
      if (!noteId) throw new ToolError("该笔记条目缺少可读取的笔记 ID");
      const c = await ima.api("openapi/note/v1/get_doc_content", { note_id: noteId, target_content_format: 0 });
      return okResult("已读取笔记内容", { kind: "note", noteId, content: String(c.content ?? "") });
    }
    const url = typeof data.url_info?.url === "string" ? data.url_info.url : "";
    if (!url) throw new ToolError("该条目没有可访问的原文链接（可能在 ima 客户端内受限）");
    const headers = data.url_info?.headers && typeof data.url_info.headers === "object" ? data.url_info.headers : {};
    const r = await ima.fetchUrlText(url, headers);
    if (r.kind === "text") {
      return okResult(
        `已读取原文（${r.contentType}，${r.text.length} 字符${r.truncated ? "，已截断" : ""}）`,
        { ...r, mediaType },
      );
    }
    return okResult(`原文为 ${r.contentType}，不支持在工作台内文本预览`, { ...r, mediaType });
  }

  async function toolAddUrls(a) {
    const knowledgeBaseId = requireString(a.knowledgeBaseId, "knowledgeBaseId", 200);
    const rawUrls = Array.isArray(a.urls) ? a.urls : [];
    if (rawUrls.length < 1 || rawUrls.length > 10) throw new ToolError("一次可添加 1–10 个链接");
    const urls = [];
    for (const item of rawUrls) {
      const raw = String(item ?? "").trim();
      if (!raw) continue;
      let parsed;
      try { parsed = new URL(raw); } catch { throw new ToolError(`链接格式不正确：${raw}`); }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ToolError(`只支持 http/https 链接：${raw}`);
      const host = parsed.hostname.toLowerCase();
      if (/(^|\.)(bilibili\.com|b23\.tv|youtube\.com|youtu\.be)$/.test(host)) {
        throw new ToolError(`视频网页暂不支持通过接口添加（${host}），请在 ima 桌面客户端内添加`);
      }
      urls.push(parsed.toString());
    }
    if (!urls.length) throw new ToolError("请至少填写一个链接");
    const folderId = typeof a.folderId === "string" && a.folderId.trim() ? a.folderId.trim() : knowledgeBaseId;
    const data = await ima.api("openapi/wiki/v1/import_urls", {
      knowledge_base_id: knowledgeBaseId,
      folder_id: folderId,
      urls,
    });
    const rawResults = data.results;
    let results;
    if (Array.isArray(rawResults)) {
      results = rawResults.map((r) => ({ url: String(r?.url || ""), retCode: toNum(r?.ret_code), ok: toNum(r?.ret_code) === 0 }));
    } else if (rawResults && typeof rawResults === "object") {
      results = Object.entries(rawResults).map(([url, r]) => ({ url: String(r?.url || url), retCode: toNum(r?.ret_code), ok: toNum(r?.ret_code) === 0 }));
    } else {
      results = urls.map((url) => ({ url, retCode: 0, ok: true }));
    }
    const failed = results.filter((r) => !r.ok);
    const text = failed.length
      ? `已提交 ${results.length} 个链接，${failed.length} 个失败：${failed.map((f) => `${f.url}（ret_code ${f.retCode}）`).join("；")}`
      : `已提交 ${results.length} 个链接到知识库`;
    return okResult(text, { results, succeeded: results.length - failed.length, failed: failed.length });
  }

  async function toolAddNoteToKb(a) {
    const noteId = requireString(a.noteId, "noteId", 200);
    const knowledgeBaseId = requireString(a.knowledgeBaseId, "knowledgeBaseId", 200);
    const titleRaw = typeof a.title === "string" && a.title.trim() ? a.title.trim().replace(/\s+/g, " ") : "未命名笔记";
    const title = titleRaw.slice(0, 200);
    assertWellFormedText(title, "标题");
    const body = {
      media_type: 11,
      note_info: { content_id: noteId },
      title,
      knowledge_base_id: knowledgeBaseId,
    };
    const data = await ima.api("openapi/wiki/v1/add_knowledge", body);
    return okResult(`笔记《${title}》已加入知识库`, { mediaId: String(data.media_id || ""), title });
  }

  async function toolUploadChunk(a) {
    pruneUploads();
    const uploadId = assertUploadId(a.uploadId);
    const name = sanitizeFileName(a.name);
    const size = Number(a.size);
    if (!Number.isInteger(size) || size <= 0) throw new ToolError("文件大小无效（必须为大于 0 的整数）");
    if (size > MAX_UPLOAD_BYTES) {
      throw new ToolError(`文件超过工作台单文件上限（${MAX_UPLOAD_BYTES / 1024 / 1024} MB），请让 Agent 用 mskit-ima-knowledge-base 技能上传`);
    }
    const offset = Number(a.offset);
    if (!Number.isInteger(offset) || offset < 0) throw new ToolError("offset 无效");
    const last = a.last === true;
    const contentType = typeof a.contentType === "string" ? a.contentType.trim().slice(0, 200) : "";

    let up = uploads.get(uploadId);
    if (!up) {
      if (offset !== 0) throw new ToolError("首块 offset 必须为 0");
      if (activeUploadBytes() + size > MAX_ACTIVE_UPLOAD_BYTES) throw new ToolError("当前上传任务总量过大，请稍后再试");
      up = { name, size, contentType, chunks: [], received: 0, complete: false, buffer: null, touchedAt: Date.now() };
      uploads.set(uploadId, up);
    } else {
      if (up.complete) throw new ToolError("该上传已接收完毕，请直接提交或中止");
      if (up.name !== name || up.size !== size) throw new ToolError("后续分块的文件名 / 大小与首块不一致");
      if (contentType && up.contentType && contentType !== up.contentType) throw new ToolError("后续分块的 Content-Type 与首块不一致");
      if (!up.contentType && contentType) up.contentType = contentType;
      if (offset !== up.received) throw new ToolError(`分块 offset 不连续（期望 ${up.received}，收到 ${offset}）`);
    }

    const buf = decodeBase64Strict(a.data);
    if (buf.length === 0 && !(last && up.received === up.size)) throw new ToolError("分块数据为空");
    if (up.received + buf.length > up.size) throw new ToolError("分块总大小超过声明大小");
    if (buf.length) up.chunks.push(buf);
    up.received += buf.length;
    up.touchedAt = Date.now();

    if (last) {
      if (up.received !== up.size) throw new ToolError(`最后一块到达时大小不一致（已收到 ${up.received} / 声明 ${up.size}）`);
      up.buffer = Buffer.concat(up.chunks);
      up.chunks = [];
      up.complete = true;
    }
    return okResult(`已接收 ${up.received}/${up.size} 字节`, { uploadId, received: up.received, size: up.size, complete: up.complete });
  }

  async function toolUploadCommit(a) {
    pruneUploads();
    const uploadId = assertUploadId(a.uploadId);
    const knowledgeBaseId = requireString(a.knowledgeBaseId, "knowledgeBaseId", 200);
    const folderId = typeof a.folderId === "string" ? a.folderId.trim() : "";
    const onRepeated = a.onRepeated === "keep" ? "keep" : "ask";
    const up = uploads.get(uploadId);
    if (!up) throw new ToolError("上传会话不存在或已过期，请重新选择文件上传");
    if (!up.complete || !up.buffer) throw new ToolError("文件尚未传输完成，无法提交");
    const buffer = up.buffer;

    const pf = preflightFile({ name: up.name, buffer, contentType: up.contentType });
    if (!pf.pass) {
      uploads.delete(uploadId);
      throw new ToolError(pf.reason || "文件未通过上传预检");
    }

    let finalName = pf.file_name;
    if (REPEAT_CHECK_TYPES.has(pf.media_type)) {
      const checkReq = {
        knowledge_base_id: knowledgeBaseId,
        params: [{ name: finalName, media_type: pf.media_type }],
      };
      if (folderId) checkReq.folder_id = folderId;
      const chk = await ima.api("openapi/wiki/v1/check_repeated_names", checkReq);
      const results = Array.isArray(chk.results) ? chk.results : [];
      const repeated = results.some((r) => (!r.name || r.name === finalName) && (r.is_repeated === true || r.is_repeated === 1));
      if (repeated && onRepeated !== "keep") {
        up.touchedAt = Date.now();
        return okResult(`知识库中已存在同名文件「${finalName}」`, {
          status: "needsConfirm",
          repeated: true,
          fileName: finalName,
          mediaType: pf.media_type,
        });
      }
      if (repeated && onRepeated === "keep") finalName = timestampedName(pf.file_name);
    }

    uploads.delete(uploadId);

    const mediaData = await ima.api("openapi/wiki/v1/create_media", {
      file_name: finalName,
      file_size: buffer.length,
      content_type: pf.content_type,
      knowledge_base_id: knowledgeBaseId,
      file_ext: pf.file_ext,
    });
    const mediaId = String(mediaData.media_id || "");
    const credential = mediaData.cos_credential || {};
    if (!mediaId || !credential.cos_key) throw new ToolError("create_media 未返回完整的媒体信息");

    await ima.uploadToCos({ buffer, contentType: pf.content_type, credential });

    const addReq = {
      media_type: pf.media_type,
      media_id: mediaId,
      title: finalName,
      knowledge_base_id: knowledgeBaseId,
      file_info: { cos_key: credential.cos_key, file_size: buffer.length, file_name: finalName },
    };
    if (folderId) addReq.folder_id = folderId;
    const addData = await ima.api("openapi/wiki/v1/add_knowledge", addReq);
    const finalMediaId = String(addData.media_id || mediaId);
    const renamed = finalName !== pf.file_name;
    return okResult(
      renamed ? `已上传「${finalName}」（原名已存在，已自动重命名）` : `已上传「${finalName}」到知识库`,
      {
        status: "done",
        fileName: finalName,
        originalName: pf.file_name,
        renamed,
        mediaId: finalMediaId,
        mediaType: pf.media_type,
        size: buffer.length,
      },
    );
  }

  async function toolUploadAbort(a) {
    const uploadId = typeof a.uploadId === "string" ? a.uploadId.trim() : "";
    uploads.delete(uploadId);
    return okResult("已取消上传", { uploadId });
  }

  async function invokeTool(name, rawArgs) {
    const a = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    try {
      switch (name) {
        case "open_ima_workbench":
          return okResult("IMA 工作台已打开。", { opened: true });
        case "get-app-data": return await toolGetAppData(a);
        case "ima_credentials_status": return await toolCredentialsStatus();
        case "ima_workbench_state": return await toolState(a);
        case "ima_save_credentials": return await toolSaveCredentials(a);
        case "ima_list_notes": return await toolListNotes(a);
        case "ima_search_notes": return await toolSearchNotes(a);
        case "ima_get_note": return await toolGetNote(a);
        case "ima_create_note": return await toolCreateNote(a);
        case "ima_append_note": return await toolAppendNote(a);
        case "ima_list_knowledge_bases": return await toolListKbs(a);
        case "ima_list_knowledge": return await toolListKnowledge(a);
        case "ima_search_knowledge": return await toolSearchKnowledge(a);
        case "ima_get_media": return await toolGetMedia(a);
        case "ima_read_media": return await toolReadMedia(a);
        case "ima_add_urls": return await toolAddUrls(a);
        case "ima_add_note_to_kb": return await toolAddNoteToKb(a);
        case "ima_upload_chunk": return await toolUploadChunk(a);
        case "ima_upload_commit": return await toolUploadCommit(a);
        case "ima_upload_abort": return await toolUploadAbort(a);
        default:
          throw new RpcError(-32601, `未知工具: ${name}`);
      }
    } catch (err) {
      if (err instanceof RpcError) throw err;
      if (err instanceof ToolError || err instanceof ImaError) {
        return {
          isError: true,
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: err.message, code: err.code ?? null },
        };
      }
      process.stderr.write(`[IMA工作台] ${name} failed: ${err?.stack || err}\n`);
      const msg = `操作失败：${err?.message || "未知错误"}`;
      return {
        isError: true,
        content: [{ type: "text", text: msg }],
        structuredContent: { ok: false, error: msg, code: null },
      };
    }
  }

  function rpcError(id, code, message) {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }

  function handleRpc(msg) {
    if (!msg || msg.jsonrpc !== "2.0") return rpcError(msg?.id ?? null, -32600, "Invalid Request");
    const { id, method } = msg;
    const isNotification = id === undefined || id === null;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};
    try {
      let result;
      switch (method) {
        case "initialize": {
          const init = initializeResult(params, SERVER_INFO);
          uiSupported = init.uiSupported;
          result = init.result;
          break;
        }
        case "notifications/initialized":
        case "notifications/cancelled":
        case "notifications/progress":
          return null;
        case "ping":
          result = {};
          break;
        case "tools/list": {
          result = {
            tools: uiSupported
              ? TOOLS
              : TOOLS.filter((t) => (t._meta?.ui?.visibility || []).includes("model")),
          };
          break;
        }
        case "tools/call":
          result = invokeTool(params?.name, params?.arguments || {});
          break;
        case "resources/list":
          result = {
            resources: [{
              uri: RESOURCE_URI,
              name: "IMA 工作台",
              mimeType: MIME,
              description: "IMA 笔记与知识库的 Qoder thread 图形界面",
            }],
          };
          break;
        case "resources/read":
          result = readResource(params);
          break;
        default:
          if (isNotification) return null;
          return rpcError(id, -32601, `Method not found: ${method}`);
      }
      const finish = (r) => (isNotification ? null : { jsonrpc: "2.0", id, result: r });
      if (result && typeof result.then === "function") {
        return result.then(finish, (e) => {
          process.stderr.write(`[IMA工作台] ${method} failed: ${e?.stack || e?.message}\n`);
          return isNotification ? null : rpcError(id, e?.code || -32603, e?.message || "Internal error");
        });
      }
      return finish(result);
    } catch (e) {
      process.stderr.write(`[IMA工作台] ${method} failed: ${e?.stack || e?.message}\n`);
      return isNotification ? null : rpcError(id, e.code || -32603, e.message || "Internal error");
    }
  }

  return { handleRpc, ima };
}

/** 启动 stdio 传输。 */
export function startStdio() {
  const server = createServer();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { process.stderr.write(`[IMA工作台] bad JSON: ${e.message}\n`); return; }
    const write = (r) => { if (r) process.stdout.write(`${JSON.stringify(r)}\n`); };
    const res = server.handleRpc(msg);
    if (res && typeof res.then === "function") res.then(write); else write(res);
  });
  rl.on("close", () => process.exit(0));
  process.stderr.write("[IMA工作台] stdio ready\n");
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  startStdio();
}
