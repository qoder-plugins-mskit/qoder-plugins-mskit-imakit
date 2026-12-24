/**
 * IMA OpenAPI 客户端（供 thread 工作台服务端使用）。
 *
 * 凭证只从用户目录的 ~/.mskit/.env 与进程环境变量解析（与已安装插件 mskit-qoderima 保持一致）：
 *   1. 进程环境变量 IMA_CLIENT_ID / IMA_API_KEY（优先）
 *   2. 用户级配置文件 ~/.mskit/.env（可用 MSKIT_ENV_FILE / IMA_ENV_FILE 覆盖路径；兼容别名键）
 * 空值与 ${...} 占位符视为未配置；工作台「凭证设置」通过 saveCredentials() 写回该文件的
 * IMA_CLIENT_ID / IMA_API_KEY，保留文件中的其它配置。本客户端不再访问任何 HTTP 工作台服务。
 * 凭证只作为请求头发往 IMA OpenAPI（或由 IMA 返回的临时 COS 凭证用于上传），绝不打印日志或返回给界面。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";

const DEFAULT_BASE_URL = "https://ima.qq.com";
const SKILL_VERSION = "1.1.11";
const AUTH_ERROR_CODES = new Set([200002, 20004]);
const API_PATH_RE = /^openapi\/(?:note\/v1|wiki\/v1)\/[A-Za-z0-9_]+$/;
const ENV_FILE_LABEL = "~/.mskit/.env";
const CLIENT_ID_KEYS = ["IMA_CLIENT_ID", "IMA_OPENAPI_CLIENTID", "IMA_CLIENTID", "CLIENT_ID"];
const API_KEY_KEYS = ["IMA_API_KEY", "IMA_OPENAPI_APIKEY", "IMA_APIKEY", "IMA_APK_KEY", "APK_KEY", "API_KEY"];
const PLACEHOLDER_RE = /^\$\{[^}]*\}$/;
const ENV_LINE_RE = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

export class ImaError extends Error {
  constructor(message, { code = null, kind = "business" } = {}) {
    super(message);
    this.name = "ImaError";
    this.code = code;
    this.kind = kind;
  }
}

/** 解析 .env 文本：支持 BOM、注释、export 前缀、单双引号、双引号转义与未加引号值的行内注释。 */
export function parseEnvText(text) {
  const out = {};
  for (const rawLine of String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      let parsed = "";
      let closed = false;
      for (let i = 1; i < value.length; i++) {
        const ch = value[i];
        if (quote === '"' && ch === "\\" && i + 1 < value.length) {
          const next = value[i + 1];
          parsed += next === "n" ? "\n" : next === "r" ? "\r" : next;
          i++;
          continue;
        }
        if (ch === quote) { closed = true; break; }
        parsed += ch;
      }
      if (closed) value = parsed;
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out[key] = value;
  }
  return out;
}

function isUsableCredential(value) {
  if (typeof value !== "string") return false;
  const v = value.trim();
  return v.length > 0 && !PLACEHOLDER_RE.test(v);
}

export function maskSecret(secret) {
  const s = String(secret || "");
  if (!s) return "";
  if (s.length <= 8) return "*".repeat(s.length);
  return `${s.slice(0, 4)}${"*".repeat(8)}${s.slice(-4)}`;
}

function formatEnvValue(value) {
  return /^[A-Za-z0-9_\-./+=:@]+$/.test(value) ? value : JSON.stringify(value);
}

/** 在 .env 文本中把指定键（含历史别名行）更新为规范键名，保留其它行与换行风格。 */
function upsertEnvText(text, updates) {
  const body = String(text || "").replace(/^\uFEFF/, "");
  const eol = /\r\n/.test(body) ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const handled = new Set();
  const out = [];
  for (const rawLine of lines) {
    const m = rawLine.match(ENV_LINE_RE);
    if (!m) { out.push(rawLine); continue; }
    const upd = updates.find((u) => u.aliases.includes(m[3]));
    if (!upd) { out.push(rawLine); continue; }
    if (!handled.has(upd.key)) {
      handled.add(upd.key);
      out.push(`${m[1]}${m[2] || ""}${upd.key}=${formatEnvValue(upd.value)}`);
    }
  }
  for (const upd of updates) {
    if (!handled.has(upd.key)) out.push(`${upd.key}=${formatEnvValue(upd.value)}`);
  }
  return out.length ? `${out.join(eol)}${eol}` : "";
}

function validateCredentialValue(raw, name) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  if (/[\u0000-\u001F\u007F]/.test(value)) throw new ImaError(`${name} 不能包含换行等控制字符`, { kind: "business" });
  if (value.length > 512) throw new ImaError(`${name} 过长（最多 512 字符）`, { kind: "business" });
  if (PLACEHOLDER_RE.test(value)) throw new ImaError(`${name} 不能是占位符，请填写真实的凭证值`, { kind: "business" });
  return value;
}

function hmacSha1(key, data) {
  return crypto.createHmac("sha1", key).update(data).digest("hex");
}
function sha1(data) {
  return crypto.createHash("sha1").update(data).digest("hex");
}

function buildCosAuthorization({ secretId, secretKey, method, pathname, headers, startTime, expiredTime }) {
  const keyTime = `${startTime};${expiredTime}`;
  const signKey = hmacSha1(secretKey, keyTime);
  const headerKeys = Object.keys(headers).sort();
  const httpHeaders = headerKeys.map((k) => `${k.toLowerCase()}=${encodeURIComponent(headers[k])}`).join("&");
  const httpString = `${method.toLowerCase()}\n${pathname}\n\n${httpHeaders}\n`;
  const stringToSign = `sha1\n${keyTime}\n${sha1(httpString)}\n`;
  const signature = hmacSha1(signKey, stringToSign);
  const headerList = headerKeys.map((k) => k.toLowerCase()).join(";");
  return [
    "q-sign-algorithm=sha1",
    `q-ak=${secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerList}`,
    "q-url-param-list=",
    `q-signature=${signature}`,
  ].join("&");
}

export function createImaClient(options = {}) {
  const env = options.env || process.env;
  const baseUrl = String(options.baseUrl || env.IMA_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const envFilePath = path.resolve(String(options.envFile || env.MSKIT_ENV_FILE || env.IMA_ENV_FILE || path.join(os.homedir(), ".mskit", ".env")));
  const cosEndpoint = String(options.cosEndpoint || env.IMA_COS_ENDPOINT || "");
  const fetchImpl = options.fetch || globalThis.fetch;
  const credentialTtlMs = Number(options.credentialTtlMs ?? env.IMA_CREDENTIAL_TTL_MS) || 5 * 60_000;
  const cosTimeoutMs = Number(options.cosTimeoutMs) || 300_000;
  const apiTimeoutMs = Number(options.apiTimeoutMs) || 30_000;

  let cachedCreds = null; // { clientId, apiKey, source, expiresAt }

  function readEnvValues() {
    try {
      return parseEnvText(fs.readFileSync(envFilePath, "utf8"));
    } catch {
      return {};
    }
  }

  function envFileExists() {
    try { return fs.existsSync(envFilePath); } catch { return false; }
  }

  function pickCredential(keys, fileValues) {
    for (const name of keys) {
      if (isUsableCredential(env[name])) {
        return { value: env[name].trim(), name, origin: "env", source: "环境变量", summarySource: `环境变量 ${name}` };
      }
    }
    for (const name of keys) {
      if (isUsableCredential(fileValues[name])) {
        return { value: fileValues[name].trim(), name, origin: "file", source: ENV_FILE_LABEL, summarySource: `${envFilePath} : ${name}` };
      }
    }
    return null;
  }

  function resolveCredentials() {
    const fileValues = readEnvValues();
    const clientId = pickCredential(CLIENT_ID_KEYS, fileValues);
    const apiKey = pickCredential(API_KEY_KEYS, fileValues);
    const origins = [clientId?.origin, apiKey?.origin].filter(Boolean);
    const labels = [];
    if (origins.includes("env")) labels.push("环境变量");
    if (origins.includes("file")) labels.push(ENV_FILE_LABEL);
    return {
      clientId,
      apiKey,
      configured: Boolean(clientId && apiKey),
      source: labels.length ? labels.join(" + ") : null,
      envFile: envFilePath,
      envFileExists: envFileExists(),
      envOverride: origins.includes("env"),
    };
  }

  /** 完整凭证（仅供进程内服务端转发给技能，绝不写入界面或日志）。 */
  function readCredentials() {
    const r = resolveCredentials();
    return {
      configured: r.configured,
      clientId: r.clientId?.value || "",
      apiKey: r.apiKey?.value || "",
      source: r.source,
      envFile: r.envFile,
      envFileExists: r.envFileExists,
      envOverride: r.envOverride,
    };
  }

  /** 供工作台界面展示的脱敏凭证信息（不含明文）。 */
  function credentialInfo() {
    const r = resolveCredentials();
    return {
      configured: r.configured,
      source: r.source,
      envFile: r.envFile,
      envFileExists: r.envFileExists,
      envOverride: r.envOverride,
      clientIdMasked: r.clientId ? maskSecret(r.clientId.value) : "",
      apiKeyMasked: r.apiKey ? maskSecret(r.apiKey.value) : "",
      clientIdMissing: !r.clientId,
      apiKeyMissing: !r.apiKey,
    };
  }

  /** 供 ima_credentials_status 工具展示的状态摘要：只有来源键名与 8 位指纹，不含明文。 */
  function credentialsStatus() {
    const fileValues = readEnvValues();
    const describe = (keys) => {
      const p = pickCredential(keys, fileValues);
      if (!p) return { configured: false, source: null, fingerprint: null };
      return {
        configured: true,
        source: p.summarySource,
        fingerprint: crypto.createHash("sha256").update(p.value).digest("hex").slice(0, 8),
      };
    };
    return {
      envFile: envFilePath,
      envFileExists: envFileExists(),
      baseUrl,
      skillVersion: SKILL_VERSION,
      clientId: describe(CLIENT_ID_KEYS),
      apiKey: describe(API_KEY_KEYS),
    };
  }

  /** 把 Client ID / API Key 写入 ~/.mskit/.env（缺省字段保持不变），保留其它配置。 */
  function saveCredentials({ clientId = "", apiKey = "" } = {}) {
    const nextClientId = validateCredentialValue(clientId, "Client ID");
    const nextApiKey = validateCredentialValue(apiKey, "API Key");
    const updates = [];
    if (nextClientId) updates.push({ key: "IMA_CLIENT_ID", aliases: CLIENT_ID_KEYS, value: nextClientId });
    if (nextApiKey) updates.push({ key: "IMA_API_KEY", aliases: API_KEY_KEYS, value: nextApiKey });
    if (!updates.length) throw new ImaError("请填写 Client ID 或 API Key", { kind: "business" });

    let existing = "";
    try { existing = fs.readFileSync(envFilePath, "utf8"); } catch { existing = ""; }
    const nextText = upsertEnvText(existing, updates);
    fs.mkdirSync(path.dirname(envFilePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(envFilePath, nextText, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(envFilePath, 0o600); } catch { /* Windows 上忽略权限位 */ }
    invalidate();
    return { path: envFilePath };
  }

  async function callOnce(creds, apiPath, body) {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}/${apiPath}`, {
        method: "POST",
        headers: {
          "ima-openapi-clientid": creds.clientId,
          "ima-openapi-apikey": creds.apiKey,
          "ima-openapi-ctx": `skill_version=${SKILL_VERSION}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(apiTimeoutMs),
      });
    } catch (err) {
      const reason = err?.name === "TimeoutError" ? "请求超时" : (err?.cause?.code || err?.message || "网络错误");
      throw new ImaError(`无法连接 IMA 服务（${baseUrl}）：${reason}`, { kind: "network" });
    }
    const text = await res.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* 非 JSON */ }
    if (!payload || typeof payload !== "object") {
      throw new ImaError(`IMA 服务返回异常（HTTP ${res.status}）`, { kind: "network" });
    }
    return payload;
  }

  async function api(apiPath, body = {}) {
    if (!API_PATH_RE.test(apiPath)) throw new ImaError(`非法接口路径：${apiPath}`, { kind: "program" });
    let creds = cachedCreds && cachedCreds.expiresAt > Date.now() ? cachedCreds : null;
    if (!creds) {
      const r = resolveCredentials();
      if (!r.configured) {
        const missing = [];
        if (!r.clientId) missing.push("IMA_CLIENT_ID");
        if (!r.apiKey) missing.push("IMA_API_KEY");
        throw new ImaError(
          `未找到 IMA 凭证：请在 ${r.envFile} 中配置 IMA_CLIENT_ID=<client-id> 与 IMA_API_KEY=<api-key>（缺少 ${missing.join(" / ")}），或在 IMA 工作台「凭证设置」中保存。`,
          { kind: "unconfigured" },
        );
      }
      creds = {
        clientId: r.clientId.value,
        apiKey: r.apiKey.value,
        source: r.source,
        expiresAt: Date.now() + credentialTtlMs,
      };
    }
    const payload = await callOnce(creds, apiPath, body);
    const code = Number(payload.code);
    if (code === 0) {
      cachedCreds = creds;
      return payload.data && typeof payload.data === "object" ? payload.data : {};
    }
    if (AUTH_ERROR_CODES.has(code)) {
      // 鉴权失败不缓存失败态：用户更新文件或凭证设置后下一次调用立即生效
      cachedCreds = null;
      throw new ImaError(
        `IMA 鉴权失败（code ${code}）：凭证来自${creds.source}，请在 IMA 工作台「凭证设置」或 ${envFilePath} 中更新 IMA_CLIENT_ID / IMA_API_KEY 后重试。`,
        { code, kind: "auth" },
      );
    }
    const msg = payload.msg || "IMA 接口调用失败";
    throw new ImaError(`${msg}（code ${code}）`, { code, kind: "business" });
  }

  /** 清空凭证缓存（凭证更新或设置保存后调用）。 */
  function invalidate() {
    cachedCreds = null;
  }

  function credentialSource() {
    return cachedCreds?.source || null;
  }

  async function uploadToCos({ buffer, contentType, credential }) {
    const cred = credential || {};
    const { secret_id: secretId, secret_key: secretKey, token, bucket_name: bucket, region, cos_key: cosKey } = cred;
    if (!secretId || !secretKey || !token || !bucket || !region || !cosKey) {
      throw new ImaError("IMA 未返回完整的 COS 上传凭证", { kind: "business" });
    }
    const startTime = String(Math.floor(Date.now() / 1000));
    const expiredTime = String(Math.floor(Date.now() / 1000) + 3600);
    const cosHost = `${bucket}.cos.${region}.myqcloud.com`;
    const signPath = `/${cosKey}`;
    const authorization = buildCosAuthorization({
      secretId,
      secretKey,
      method: "PUT",
      pathname: signPath,
      headers: { "content-length": String(buffer.length), host: cosHost },
      startTime,
      expiredTime,
    });

    let target;
    if (cosEndpoint) {
      const base = new URL(cosEndpoint);
      target = {
        transport: base.protocol === "https:" ? https : http,
        hostname: base.hostname,
        port: base.port ? Number(base.port) : undefined,
        path: `${base.pathname.replace(/\/+$/, "")}/${cosKey}`,
      };
    } else {
      target = { transport: https, hostname: cosHost, port: 443, path: signPath };
    }

    await new Promise((resolve, reject) => {
      const req = target.transport.request({
        hostname: target.hostname,
        port: target.port,
        path: target.path,
        method: "PUT",
        headers: {
          "Content-Type": contentType || "application/octet-stream",
          "Content-Length": buffer.length,
          Authorization: authorization,
          "x-cos-security-token": token,
        },
        timeout: cosTimeoutMs,
      }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { if (text.length < 2000) text += chunk; });
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve();
          else reject(new ImaError(`COS 上传失败（HTTP ${res.statusCode}）：${text.slice(0, 200)}`, { kind: "business" }));
        });
      });
      req.on("timeout", () => req.destroy(new Error("上传超时")));
      req.on("error", (err) => reject(new ImaError(`COS 上传失败：${err.message}`, { kind: "network" })));
      req.write(buffer);
      req.end();
    });
  }

  /** 读取 IMA 返回的临时原文链接；仅携带 IMA 随链接下发的 headers，绝不附带 IMA 凭证。 */
  async function fetchUrlText(url, headers = {}, opts = {}) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new ImaError("原文链接无效"); }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new ImaError("原文链接协议不受支持");
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      if (typeof v === "string" && /^[A-Za-z0-9-]+$/.test(k)) cleanHeaders[k] = v;
    }
    let res;
    try {
      res = await fetchImpl(parsed.toString(), {
        headers: cleanHeaders,
        redirect: "follow",
        signal: AbortSignal.timeout(opts.timeoutMs || 20_000),
      });
    } catch (err) {
      throw new ImaError(`读取原文失败：${err?.name === "TimeoutError" ? "请求超时" : (err?.message || "网络错误")}`, { kind: "network" });
    }
    if (!res.ok) throw new ImaError(`读取原文失败（HTTP ${res.status}）`, { kind: "business" });
    const ct = String(res.headers.get("content-type") || "").toLowerCase();
    const isText = ct.startsWith("text/") || ct.includes("json") || ct.includes("xml") || ct.includes("markdown");
    if (!isText) {
      const size = Number(res.headers.get("content-length")) || null;
      try { await res.body?.cancel(); } catch { /* 忽略取消异常 */ }
      return { kind: "binary", contentType: ct || "application/octet-stream", size };
    }
    const maxBytes = opts.maxBytes || 384 * 1024;
    const chunks = [];
    let total = 0;
    let truncatedByBytes = false;
    const reader = res.body?.getReader();
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (total + value.length > maxBytes) {
          const remain = maxBytes - total;
          if (remain > 0) chunks.push(Buffer.from(value.subarray(0, remain)));
          total = maxBytes;
          truncatedByBytes = true;
          try { await reader.cancel(); } catch { /* 忽略取消异常 */ }
          break;
        }
        chunks.push(Buffer.from(value));
        total += value.length;
      }
    }
    let text = Buffer.concat(chunks).toString("utf8");
    let truncated = truncatedByBytes;
    const maxChars = 80_000;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    return { kind: "text", contentType: ct || "text/plain", text, truncated, bytes: total };
  }

  return {
    api,
    uploadToCos,
    fetchUrlText,
    invalidate,
    credentialSource,
    readCredentials,
    credentialInfo,
    credentialsStatus,
    saveCredentials,
    config: { baseUrl, envFile: envFilePath },
  };
}
