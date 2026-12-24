/**
 * IMA 工作台自动化测试。
 *
 *   node --test thread-app/test.mjs
 *
 * 覆盖：上传预检 / ima 客户端（~/.mskit/.env 读写、别名与占位符、鉴权、错误分类、COS 签名、原文抓取）/ MCP 协议与工具（读、写、上传、同名保留两者、凭证工具）。
 * 全部使用本地假数据与临时目录，不访问真实 IMA 或 COS，也不读写真实的 ~/.mskit/.env。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";

import { createServer, TOOLS } from "./server.mjs";
import { createImaClient, ImaError, parseEnvText } from "./ima.mjs";
import { preflightFile, timestampedName, MAX_UPLOAD_BYTES } from "./upload.mjs";

const MIME = "text/html;profile=mcp-app";
const RESOURCE_URI = "ui://ima-workbench/workbench.html";

// ---------- 工具 ----------

function jsonRes(obj, status = 200, contentType = "application/json") {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": contentType } });
}

async function callRpc(server, method, params, id = 1) {
  const res = await server.handleRpc({ jsonrpc: "2.0", id, method, params });
  return res;
}
async function callTool(server, name, args, id = 1) {
  const res = await callRpc(server, "tools/call", { name, arguments: args }, id);
  assert.ok(res && res.result, `tools/call ${name} 应返回 result，实际：${JSON.stringify(res)}`);
  return res.result;
}
function structured(result) {
  assert.ok(result.structuredContent, `应返回 structuredContent：${JSON.stringify(result)}`);
  return result.structuredContent;
}

function fakeIma(handlers = {}) {
  const calls = [];
  const ima = {
    calls,
    invalidated: 0,
    invalidate() { ima.invalidated += 1; },
    credentialSource() { return handlers.credentialSourceValue ?? "测试凭证"; },
    credentialInfo() {
      if (handlers.credentialInfo) return handlers.credentialInfo();
      return {
        configured: true,
        source: "~/.mskit/.env",
        envFile: "/home/test/.mskit/.env",
        envFileExists: true,
        envOverride: false,
        clientIdMasked: "test********-id",
        apiKeyMasked: "test********key",
        clientIdMissing: false,
        apiKeyMissing: false,
      };
    },
    readCredentials() {
      if (handlers.readCredentials) return handlers.readCredentials();
      return {
        configured: true,
        clientId: "test-client-id",
        apiKey: "test-api-key",
        source: "~/.mskit/.env",
        envFile: "/home/test/.mskit/.env",
        envFileExists: true,
        envOverride: false,
      };
    },
    credentialsStatus() {
      if (handlers.credentialsStatus) return handlers.credentialsStatus();
      return {
        envFile: "/home/test/.mskit/.env",
        envFileExists: true,
        baseUrl: "https://ima.qq.com",
        skillVersion: "1.1.11",
        clientId: { configured: true, source: "/home/test/.mskit/.env : IMA_CLIENT_ID", fingerprint: "aaaaaaaa" },
        apiKey: { configured: true, source: "/home/test/.mskit/.env : IMA_API_KEY", fingerprint: "bbbbbbbb" },
      };
    },
    async saveCredentials(args) {
      calls.push({ apiPath: "saveCredentials", args });
      if (handlers.saveCredentials) return handlers.saveCredentials(args);
      return { path: "/home/test/.mskit/.env" };
    },
    async api(apiPath, body) {
      calls.push({ apiPath, body: body && typeof body === "object" ? JSON.parse(JSON.stringify(body)) : body });
      const h = handlers[apiPath];
      if (!h) throw new Error(`unexpected api path: ${apiPath}`);
      const out = await h(body);
      if (out && out.__throw) throw out.__throw;
      return out === undefined ? {} : out;
    },
    async fetchUrlText(url, headers, opts) {
      calls.push({ apiPath: "fetchUrlText", url, headers, opts });
      const h = handlers.fetchUrlText;
      if (!h) throw new Error("unexpected fetchUrlText");
      return h(url, headers, opts);
    },
    async uploadToCos(args) {
      calls.push({ apiPath: "uploadToCos", args });
      const h = handlers.uploadToCos;
      if (h) return h(args);
      return undefined;
    },
  };
  return ima;
}
const apiCalls = (ima, apiPath) => ima.calls.filter((c) => c.apiPath === apiPath);

// ============================================================
// 1. upload.mjs 预检
// ============================================================

test("preflightFile: 常见类型通过并按扩展名/Content-Type 归类", () => {
  const pdf = preflightFile({ name: "报告.pdf", buffer: Buffer.from("%PDF-1.4 x"), contentType: "application/pdf" });
  assert.equal(pdf.pass, true);
  assert.equal(pdf.media_type, 1);
  assert.equal(pdf.file_ext, "pdf");
  assert.equal(pdf.file_size, Buffer.byteLength("%PDF-1.4 x"));

  const md = preflightFile({ name: "note.md", buffer: Buffer.from("# hi") });
  assert.equal(md.pass, true);
  assert.equal(md.media_type, 7);
  assert.equal(md.content_type, "text/markdown");

  const xmind = preflightFile({ name: "a.xmind", buffer: Buffer.from("zipdata"), contentType: "application/zip" });
  assert.equal(xmind.pass, true);
  assert.equal(xmind.media_type, 14);

  const noExt = preflightFile({ name: "README", buffer: Buffer.from("hello"), contentType: "text/markdown" });
  assert.equal(noExt.pass, true);
  assert.equal(noExt.file_ext, "md");
  assert.equal(noExt.media_type, 7);

  const csv = preflightFile({ name: "a.csv", buffer: Buffer.from("a,b\n1,2") });
  assert.equal(csv.pass, true);
  assert.equal(csv.media_type, 5);
});

test("preflightFile: 拒绝视频、网页、未知类型与空信息", () => {
  const video = preflightFile({ name: "clip.mp4", buffer: Buffer.from([1, 2, 3]), contentType: "video/mp4" });
  assert.equal(video.pass, false);
  assert.match(video.reason, /不支持上传视频/);

  const videoCt = preflightFile({ name: "blob", buffer: Buffer.from([1]), contentType: "video/webm" });
  assert.equal(videoCt.pass, false);

  const mhtml = preflightFile({ name: "page.mhtml", buffer: Buffer.from("<html>") });
  assert.equal(mhtml.pass, false);
  assert.match(mhtml.reason, /添加链接/);

  const xhtml = preflightFile({ name: "page.xhtml", buffer: Buffer.from("<html>"), contentType: "application/xhtml+xml" });
  assert.equal(xhtml.pass, false);

  const unknown = preflightFile({ name: "a.exe", buffer: Buffer.from("MZ") });
  assert.equal(unknown.pass, false);
  assert.match(unknown.reason, /不支持的文件类型/);

  const nothing = preflightFile({ name: "noext", buffer: Buffer.from("x") });
  assert.equal(nothing.pass, false);
  assert.match(nothing.reason, /没有扩展名/);
});

test("preflightFile: 图片签名校验与类型上限", () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const okPng = preflightFile({ name: "pic.png", buffer: pngBytes, contentType: "image/png" });
  assert.equal(okPng.pass, true);
  assert.equal(okPng.media_type, 9);

  const fakePng = preflightFile({ name: "pic.png", buffer: Buffer.from("not a png"), contentType: "image/png" });
  assert.equal(fakePng.pass, false);
  assert.match(fakePng.reason, /图片签名无效/);

  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const mismatch = preflightFile({ name: "pic.png", buffer: jpgBytes });
  assert.equal(mismatch.pass, false);
  assert.match(mismatch.reason, /不一致/);

  const okJpg = preflightFile({ name: "pic.jpg", buffer: jpgBytes, contentType: "image/jpeg" });
  assert.equal(okJpg.pass, true);

  const webp = preflightFile({ name: "pic.webp", buffer: Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "binary") });
  assert.equal(webp.pass, true);

  const bigMd = Buffer.alloc(10 * 1024 * 1024 + 1);
  const tooBig = preflightFile({ name: "big.md", buffer: bigMd });
  assert.equal(tooBig.pass, false);
  assert.match(tooBig.reason, /超过该类型上限/);

  const mdLimitOk = preflightFile({ name: "ok.md", buffer: Buffer.alloc(10 * 1024 * 1024) });
  assert.equal(mdLimitOk.pass, true);
});

test("timestampedName: 在扩展名前追加时间戳", () => {
  const d = new Date(2026, 0, 2, 3, 4, 5);
  assert.equal(timestampedName("报告.pdf", d), "报告_20260102030405.pdf");
  assert.equal(timestampedName("README", d), "README_20260102030405");
  assert.equal(timestampedName("a.b.c.md", d), "a.b.c_20260102030405.md");
  assert.equal(MAX_UPLOAD_BYTES, 50 * 1024 * 1024);
});

// ============================================================
// 2. ima.mjs 客户端
// ============================================================

function tempEnvFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ima-env-"));
  const file = path.join(dir, ".env");
  if (content != null) fs.writeFileSync(file, content, "utf8");
  return { dir, file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("parseEnvText: 解析 export、引号、行内注释、BOM 与转义", () => {
  const v = parseEnvText('\uFEFFexport IMA_CLIENT_ID="abc"\nIMA_API_KEY=xyz # 行内注释\n# 整行注释\nOTHER=1\nSINGLE=\'a b\'\nESC="a\\"b"\nBAD LINE\n=novalue\nDUP=1\nDUP=2\n');
  assert.equal(v.IMA_CLIENT_ID, "abc");
  assert.equal(v.IMA_API_KEY, "xyz");
  assert.equal(v.OTHER, "1");
  assert.equal(v.SINGLE, "a b");
  assert.equal(v.ESC, 'a"b');
  assert.equal("=" in v, false);
  assert.equal(v.DUP, "2");
  assert.equal(Object.keys(v).length, 6);
});

test("ima 客户端: 从 ~/.mskit/.env 读取凭证（别名键、引号与脱敏信息）", async () => {
  const tmp = tempEnvFile('IMA_OPENAPI_CLIENTID="client-1234567890" # 旧别名\nIMA_APK_KEY=\'apikey-1234567890\'\nARK_API_KEY=ark-123\n');
  const jobs = [];
  const fetchMock = async (url, init) => {
    jobs.push({ url: String(url), headers: init.headers });
    return jsonRes({ code: 0, data: { from: "file" } });
  };
  try {
    const ima = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file }, fetch: fetchMock });
    const r = await ima.api("openapi/note/v1/list_note", {});
    assert.equal(r.from, "file");
    assert.equal(jobs[0].url, "https://ima.qq.com/openapi/note/v1/list_note");
    assert.equal(jobs[0].headers["ima-openapi-clientid"], "client-1234567890");
    assert.equal(jobs[0].headers["ima-openapi-apikey"], "apikey-1234567890");
    assert.match(jobs[0].headers["ima-openapi-ctx"], /skill_version=/);
    assert.equal(ima.credentialSource(), "~/.mskit/.env");
    const info = ima.credentialInfo();
    assert.equal(info.configured, true);
    assert.equal(info.source, "~/.mskit/.env");
    assert.equal(info.envFile, tmp.file);
    assert.equal(info.envFileExists, true);
    assert.equal(info.envOverride, false);
    assert.equal(info.clientIdMasked, "clie********7890");
    assert.equal(info.apiKeyMasked, "apik********7890");
    assert.ok(!JSON.stringify(info).includes("client-1234567890"));
    assert.ok(!JSON.stringify(info).includes("apikey-1234567890"));
    const creds = ima.readCredentials();
    assert.equal(creds.configured, true);
    assert.equal(creds.clientId, "client-1234567890");
    assert.equal(creds.apiKey, "apikey-1234567890");
  } finally {
    tmp.cleanup();
  }
});

test("ima 客户端: 进程环境变量优先于文件，可混用，占位符视为未配置，缓存期内不重读文件", async () => {
  const tmp = tempEnvFile("IMA_CLIENT_ID=file-id\nIMA_API_KEY=file-key\n");
  const jobs = [];
  const fetchMock = async (url, init) => {
    jobs.push(init.headers);
    return jsonRes({ code: 0, data: { n: jobs.length } });
  };
  try {
    const bothEnv = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file, IMA_CLIENT_ID: "env-id", IMA_API_KEY: "env-key" }, fetch: fetchMock });
    await bothEnv.api("openapi/note/v1/list_note", {});
    assert.equal(jobs[0]["ima-openapi-clientid"], "env-id");
    assert.equal(jobs[0]["ima-openapi-apikey"], "env-key");
    assert.equal(bothEnv.credentialSource(), "环境变量");

    const mixed = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file, IMA_CLIENT_ID: "env-id" }, fetch: fetchMock });
    await mixed.api("openapi/note/v1/list_note", {});
    assert.equal(jobs[1]["ima-openapi-clientid"], "env-id");
    assert.equal(jobs[1]["ima-openapi-apikey"], "file-key");
    assert.equal(mixed.credentialSource(), "环境变量 + ~/.mskit/.env");
    assert.equal(mixed.credentialInfo().envOverride, true);

    const placeholderEnv = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file, IMA_CLIENT_ID: "${IMA_CLIENT_ID}", IMA_API_KEY: "  " }, fetch: fetchMock });
    await placeholderEnv.api("openapi/note/v1/list_note", {});
    assert.equal(jobs[2]["ima-openapi-clientid"], "file-id");
    assert.equal(jobs[2]["ima-openapi-apikey"], "file-key");
    assert.equal(placeholderEnv.credentialSource(), "~/.mskit/.env");

    fs.writeFileSync(tmp.file, "IMA_CLIENT_ID=file-id-2\nIMA_API_KEY=file-key-2\n", "utf8");
    await placeholderEnv.api("openapi/note/v1/list_note", {});
    assert.equal(jobs[3]["ima-openapi-clientid"], "file-id", "缓存期内不应重读文件");
    placeholderEnv.invalidate();
    await placeholderEnv.api("openapi/note/v1/list_note", {});
    assert.equal(jobs[4]["ima-openapi-clientid"], "file-id-2");
    assert.equal(jobs[4]["ima-openapi-apikey"], "file-key-2");
  } finally {
    tmp.cleanup();
  }
});

test("ima 客户端: 占位符 / 空值视为未配置，错误信息指向 ~/.mskit/.env 与凭证设置", async () => {
  const tmp = tempEnvFile("IMA_CLIENT_ID=${IMA_CLIENT_ID}\nIMA_API_KEY=\n");
  try {
    const ima = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file }, fetch: async () => { throw new Error("should not reach network"); } });
    await assert.rejects(ima.api("openapi/note/v1/list_notebook", {}), (e) => {
      assert.ok(e instanceof ImaError);
      assert.equal(e.kind, "unconfigured");
      assert.match(e.message, /未找到 IMA 凭证/);
      assert.ok(e.message.includes(tmp.file));
      assert.match(e.message, /IMA_CLIENT_ID/);
      assert.match(e.message, /IMA_API_KEY/);
      assert.match(e.message, /凭证设置/);
      return true;
    });
    const missing = createImaClient({ env: { MSKIT_ENV_FILE: path.join(tmp.dir, "nope.env") }, fetch: async () => { throw new Error("offline"); } });
    await assert.rejects(missing.api("openapi/note/v1/list_notebook", {}), (e) => e.kind === "unconfigured" && /缺少 IMA_CLIENT_ID \/ IMA_API_KEY/.test(e.message));
    const info = missing.credentialInfo();
    assert.equal(info.configured, false);
    assert.equal(info.envFileExists, false);
    assert.equal(info.clientIdMasked, "");
    assert.equal(info.apiKeyMasked, "");
    assert.equal(info.clientIdMissing, true);
    assert.equal(info.apiKeyMissing, true);
  } finally {
    tmp.cleanup();
  }
});

test("ima 客户端: 鉴权失败分类，修正文件后无需重启即可恢复", async () => {
  const tmp = tempEnvFile("IMA_CLIENT_ID=bad-id\nIMA_API_KEY=bad-secret-123456\n");
  const seen = [];
  const fetchMock = async (url, init) => {
    seen.push(init.headers["ima-openapi-clientid"]);
    if (init.headers["ima-openapi-clientid"] === "bad-id") return jsonRes({ code: 200002, msg: "api key invalid" });
    return jsonRes({ code: 0, data: { recovered: true } });
  };
  try {
    const ima = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file }, fetch: fetchMock });
    await assert.rejects(ima.api("openapi/note/v1/list_notebook", {}), (e) => {
      assert.equal(e.kind, "auth");
      assert.equal(e.code, 200002);
      assert.match(e.message, /鉴权失败/);
      assert.match(e.message, /凭证设置/);
      assert.ok(!e.message.includes("bad-secret-123456"), "错误信息不得泄露凭证");
      return true;
    });
    fs.writeFileSync(tmp.file, "IMA_CLIENT_ID=good-id\nIMA_API_KEY=good-secret-123456\n", "utf8");
    const r = await ima.api("openapi/note/v1/list_notebook", {});
    assert.equal(r.recovered, true);
    assert.equal(seen[1], "good-id");
    assert.equal(ima.credentialSource(), "~/.mskit/.env");

    const imaAuth2 = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file, IMA_CLIENT_ID: "env-id", IMA_API_KEY: "env-secret-123456" }, fetch: async () => jsonRes({ code: 20004, msg: "invalid" }) });
    await assert.rejects(imaAuth2.api("openapi/note/v1/list_notebook", {}), (e) => {
      assert.equal(e.kind, "auth");
      assert.equal(e.code, 20004);
      assert.ok(!e.message.includes("env-secret-123456"));
      return true;
    });
  } finally {
    tmp.cleanup();
  }
});

test("saveCredentials: 写入 ~/.mskit/.env，保留其它配置，支持别名替换与新建文件", async () => {
  const tmp = tempEnvFile("# 我的配置\nARK_API_KEY=ark-123\nIMA_CLIENT_ID=old-id # 旧值\nexport CLIENT_ID=alias-old\nSEEDREAM_MODEL_ID=doubao\nIMA_API_KEY=old-key\n");
  const jobs = [];
  const fetchMock = async (url, init) => {
    jobs.push(init.headers);
    return jsonRes({ code: 0, data: { ok: true } });
  };
  try {
    const ima = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file }, fetch: fetchMock });
    const saved = ima.saveCredentials({ clientId: "new-client-123456", apiKey: "new-apikey-123456" });
    assert.equal(saved.path, tmp.file);
    const text = fs.readFileSync(tmp.file, "utf8");
    assert.match(text, /^# 我的配置/m);
    assert.match(text, /^ARK_API_KEY=ark-123$/m);
    assert.match(text, /^SEEDREAM_MODEL_ID=doubao$/m);
    assert.match(text, /^IMA_CLIENT_ID=new-client-123456$/m);
    assert.match(text, /^IMA_API_KEY=new-apikey-123456$/m);
    assert.ok(!text.includes("old-id") && !text.includes("alias-old") && !text.includes("old-key"));

    const info = ima.credentialInfo();
    assert.equal(info.configured, true);
    assert.equal(info.source, "~/.mskit/.env");
    assert.equal(info.clientIdMasked, "new-********3456");
    assert.equal(info.apiKeyMasked, "new-********3456");

    await ima.api("openapi/note/v1/list_note", {});
    assert.equal(jobs[0]["ima-openapi-clientid"], "new-client-123456");
    assert.equal(jobs[0]["ima-openapi-apikey"], "new-apikey-123456");

    // 只更新 API Key：Client ID 保持不变，不产生重复行
    ima.saveCredentials({ apiKey: "second-apikey-9999" });
    const text2 = fs.readFileSync(tmp.file, "utf8");
    assert.match(text2, /^IMA_CLIENT_ID=new-client-123456$/m);
    assert.match(text2, /^IMA_API_KEY=second-apikey-9999$/m);
    assert.equal((text2.match(/^IMA_CLIENT_ID=/gm) || []).length, 1);
    assert.equal((text2.match(/^IMA_API_KEY=/gm) || []).length, 1);

    // 保存后缓存失效，下一次调用使用新值
    await ima.api("openapi/note/v1/list_note", {});
    assert.equal(jobs[1]["ima-openapi-apikey"], "second-apikey-9999");

    // 非法输入
    assert.throws(() => ima.saveCredentials({}), /请填写 Client ID 或 API Key/);
    assert.throws(() => ima.saveCredentials({ clientId: "a\nb" }), /控制字符/);
    assert.throws(() => ima.saveCredentials({ apiKey: "${IMA_API_KEY}" }), /占位符/);
    assert.throws(() => ima.saveCredentials({ clientId: "x".repeat(600) }), /过长/);

    // 新建不存在的文件（自动创建目录），特殊字符值加引号保存
    const fresh = path.join(tmp.dir, "nested", ".env");
    const ima2 = createImaClient({ env: { MSKIT_ENV_FILE: fresh }, fetch: fetchMock });
    ima2.saveCredentials({ apiKey: "key with space #hash" });
    assert.equal(fs.readFileSync(fresh, "utf8"), 'IMA_API_KEY="key with space #hash"\n');
    assert.equal(ima2.readCredentials().configured, false);
    assert.equal(ima2.readCredentials().apiKey, "key with space #hash");
    ima2.saveCredentials({ clientId: "only-id" });
    assert.equal(ima2.readCredentials().configured, true);
    assert.equal(ima2.readCredentials().source, "~/.mskit/.env");
  } finally {
    tmp.cleanup();
  }
});

test("credentialsStatus: 返回来源、8 位指纹与文件信息，不含明文", () => {
  const tmp = tempEnvFile("IMA_CLIENT_ID=status-client-id\nIMA_API_KEY=status-api-key\n");
  try {
    const ima = createImaClient({ env: { MSKIT_ENV_FILE: tmp.file } });
    const st = ima.credentialsStatus();
    assert.equal(st.envFile, tmp.file);
    assert.equal(st.envFileExists, true);
    assert.equal(st.baseUrl, "https://ima.qq.com");
    assert.equal(st.clientId.configured, true);
    assert.equal(st.clientId.source, `${tmp.file} : IMA_CLIENT_ID`);
    assert.match(st.clientId.fingerprint, /^[0-9a-f]{8}$/);
    assert.equal(st.apiKey.configured, true);
    assert.equal(st.apiKey.source, `${tmp.file} : IMA_API_KEY`);
    assert.match(st.apiKey.fingerprint, /^[0-9a-f]{8}$/);
    const dumped = JSON.stringify(st);
    assert.ok(!dumped.includes("status-client-id") && !dumped.includes("status-api-key"));
  } finally {
    tmp.cleanup();
  }
});

test("ima 客户端: 业务错误 / 网络错误 / 非法路径分类", async () => {
  const envFile = path.join(os.tmpdir(), "ima-missing-" + Date.now() + ".env");
  const imaBiz = createImaClient({ env: { IMA_CLIENT_ID: "id", IMA_API_KEY: "key", MSKIT_ENV_FILE: envFile }, fetch: async () => jsonRes({ code: 220030, msg: "没有权限通过skill获取订阅知识库的文件，请前往ima客户端尝试" }) });
  await assert.rejects(imaBiz.api("openapi/wiki/v1/get_media_info", { media_id: "m" }), (e) => {
    assert.equal(e.kind, "business");
    assert.equal(e.code, 220030);
    assert.match(e.message, /220030/);
    return true;
  });

  const imaNet = createImaClient({ env: { IMA_CLIENT_ID: "id", IMA_API_KEY: "key", MSKIT_ENV_FILE: envFile }, fetch: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(imaNet.api("openapi/note/v1/list_notebook", {}), (e) => {
    assert.equal(e.kind, "network");
    assert.match(e.message, /无法连接 IMA 服务/);
    return true;
  });

  const imaBadPath = createImaClient({ env: { IMA_CLIENT_ID: "id", IMA_API_KEY: "key", MSKIT_ENV_FILE: envFile }, fetch: async () => jsonRes({ code: 0, data: {} }) });
  await assert.rejects(imaBadPath.api("openapi/evil/v1/hack", {}), (e) => e.kind === "program");
});

test("ima 客户端: invalidate 后重新解析凭证源", async () => {
  let phase = 1;
  const jobs = [];
  const fetchMock = async (url, init) => {
    if (!String(url).startsWith("https://ima.qq.com/")) throw new Error("offline");
    jobs.push(init.headers["ima-openapi-clientid"]);
    if (phase === 1) return jsonRes({ code: 200002, msg: "expired" });
    return jsonRes({ code: 0, data: { ok: phase } });
  };
  const ima = createImaClient({
    env: { IMA_CLIENT_ID: "id", IMA_API_KEY: "key", MSKIT_ENV_FILE: path.join(os.tmpdir(), "ima-nofile-" + Date.now() + ".env") },
    fetch: fetchMock,
  });
  await assert.rejects(ima.api("openapi/note/v1/list_notebook", {}));
  phase = 2;
  ima.invalidate();
  const r = await ima.api("openapi/note/v1/list_notebook", {});
  assert.equal(r.ok, 2);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1], "id");
});

test("ima 客户端: fetchUrlText 仅透传原文 headers，支持截断与二进制识别", async () => {
  const seen = [];
  const fetchMock = async (url, init) => {
    seen.push({ url, headers: init.headers });
    if (String(url).endsWith(".md")) {
      return new Response("x".repeat(100), { status: 200, headers: { "content-type": "text/markdown" } });
    }
    return new Response("BINARYDATA", { status: 200, headers: { "content-type": "application/pdf", "content-length": "10" } });
  };
  const ima = createImaClient({ env: { IMA_CLIENT_ID: "id", IMA_API_KEY: "key" }, fetch: fetchMock });
  const t = await ima.fetchUrlText("https://cdn.example/a.md", { "X-IMA-Sign": "sig", "Bad Header": "x", Authorization: 123 }, { maxBytes: 16 });
  assert.equal(t.kind, "text");
  assert.equal(t.truncated, true);
  assert.equal(t.bytes, 16);
  assert.equal(t.text.length, 16);
  assert.deepEqual(seen[0].headers, { "X-IMA-Sign": "sig" });
  assert.equal(t.contentType, "text/markdown");

  const b = await ima.fetchUrlText("https://cdn.example/a.pdf", {});
  assert.equal(b.kind, "binary");
  assert.equal(b.contentType, "application/pdf");
  assert.equal(b.size, 10);

  await assert.rejects(ima.fetchUrlText("file:///etc/passwd", {}), (e) => e instanceof ImaError);
  await assert.rejects(ima.fetchUrlText("ftp://example.com/a", {}), (e) => e instanceof ImaError);
});

test("ima 客户端: uploadToCos 生成合法 COS 签名并发送到 COS 端点", async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      if (req.url === "/fail.bin") { res.writeHead(403); res.end("AccessDenied"); return; }
      res.writeHead(200);
      res.end("ok");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const ima = createImaClient({ env: { IMA_CLIENT_ID: "id", IMA_API_KEY: "key", IMA_COS_ENDPOINT: `http://127.0.0.1:${port}` } });
    const buffer = Buffer.from("hello-cos-upload");
    const credential = {
      secret_id: "AKIDtest", secret_key: "SECRETtest", token: "TOKENtest",
      bucket_name: "bkt-1250000000", region: "ap-shanghai", cos_key: "kb/2026/a.md",
    };
    await ima.uploadToCos({ buffer, contentType: "text/markdown", credential });
    assert.equal(received.length, 1);
    const req = received[0];
    assert.equal(req.method, "PUT");
    assert.equal(req.url, "/kb/2026/a.md");
    assert.equal(req.headers["content-type"], "text/markdown");
    assert.equal(req.headers["x-cos-security-token"], "TOKENtest");
    assert.equal(Number(req.headers["content-length"]), buffer.length);
    assert.ok(req.body.equals(buffer));

    const auth = req.headers.authorization;
    assert.match(auth, /^q-sign-algorithm=sha1&q-ak=AKIDtest&/);
    assert.match(auth, /q-header-list=content-length;host/);
    const params = Object.fromEntries(auth.split("&").map((kv) => kv.split("=")));
    const keyTime = params["q-key-time"];
    assert.equal(keyTime, params["q-sign-time"]);
    const [start, expired] = keyTime.split(";").map(Number);
    assert.ok(expired - start === 3600);
    // 独立复算签名
    const hmac = (k, d) => crypto.createHmac("sha1", k).update(d).digest("hex");
    const sha1 = (d) => crypto.createHash("sha1").update(d).digest("hex");
    const signKey = hmac("SECRETtest", keyTime);
    const host = "bkt-1250000000.cos.ap-shanghai.myqcloud.com";
    const httpHeaders = `content-length=${encodeURIComponent(String(buffer.length))}&host=${encodeURIComponent(host)}`;
    const httpString = `put\n/kb/2026/a.md\n\n${httpHeaders}\n`;
    const stringToSign = `sha1\n${keyTime}\n${sha1(httpString)}\n`;
    assert.equal(params["q-signature"], hmac(signKey, stringToSign));

    const badCred = { ...credential, cos_key: "fail.bin" };
    await assert.rejects(ima.uploadToCos({ buffer, contentType: "text/plain", credential: badCred }), (e) => {
      assert.ok(e instanceof ImaError);
      assert.equal(e.kind, "business");
      assert.match(e.message, /COS 上传失败（HTTP 403）/);
      return true;
    });

    await assert.rejects(ima.uploadToCos({ buffer, contentType: "text/plain", credential: { secret_id: "a" } }), (e) => e instanceof ImaError && /COS 上传凭证/.test(e.message));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ============================================================
// 3. server.mjs 协议与资源
// ============================================================

test("协议: initialize 识别 MCP Apps UI 扩展并按支持与否过滤工具", async () => {
  const server = createServer({ ima: fakeIma() });
  const withUi = await callRpc(server, "initialize", {
    protocolVersion: "2026-01-26",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [MIME] } } },
  });
  assert.equal(withUi.result.protocolVersion, "2026-01-26");
  assert.deepEqual(withUi.result.capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes, [MIME]);
  assert.equal(withUi.result.serverInfo.name, "mskit-mcp-imakit");
  const listUi = await callRpc(server, "tools/list", {});
  assert.equal(listUi.result.tools.length, TOOLS.length);
  assert.equal(listUi.result.tools.length, 20);

  const withoutUi = await callRpc(server, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=plain"] } } },
  });
  assert.equal(withoutUi.result.protocolVersion, "2025-03-26");
  const listPlain = await callRpc(server, "tools/list", {});
  assert.deepEqual(listPlain.result.tools.map((t) => t.name), ["open_ima_workbench", "get-app-data", "ima_credentials_status"]);

  // 与 SeedreamKit 一致：宿主未声明该扩展（mimeTypes 为空）时按支持 UI 处理
  const noExt = await callRpc(server, "initialize", { capabilities: {} });
  assert.equal(noExt.result.protocolVersion, "2026-01-26");
  const listNoExt = await callRpc(server, "tools/list", {});
  assert.equal(listNoExt.result.tools.length, TOOLS.length);

  assert.equal(await callRpc(server, "notifications/initialized", undefined, undefined), null);
  const ping = await callRpc(server, "ping", {});
  assert.deepEqual(ping.result, {});
  const unknown = await callRpc(server, "nope/method", {});
  assert.equal(unknown.error.code, -32601);
});

test("工具元数据: 入口工具挂 thread，凭证工具仅模型可见，其余工具仅 app 可见", () => {
  const entry = TOOLS.find((t) => t.name === "open_ima_workbench");
  assert.equal(entry._meta.ui.resourceUri, RESOURCE_URI);
  assert.deepEqual(entry._meta.ui.visibility, ["app", "model"]);
  assert.deepEqual(entry._meta["qoder/ui"].entrypoints, [{ type: "thread" }]);
  assert.equal(entry.annotations.readOnlyHint, true);
  const modelOnly = new Set(["get-app-data", "ima_credentials_status"]);
  for (const t of TOOLS) {
    assert.ok(t.description && t.inputSchema, `${t.name} 缺少描述或 schema`);
    if (t.name === "open_ima_workbench") continue;
    if (modelOnly.has(t.name)) {
      assert.deepEqual(t._meta.ui.visibility, ["model"], `${t.name} 应仅模型可见`);
      assert.equal(t._meta.ui.resourceUri, undefined, `${t.name} 不应挂 UI 资源`);
      assert.equal(t.annotations.readOnlyHint, true);
      continue;
    }
    assert.deepEqual(t._meta.ui.visibility, ["app"], `${t.name} 应仅 app 可见`);
    assert.equal(t._meta.ui.resourceUri, RESOURCE_URI);
  }
  const saveCred = TOOLS.find((t) => t.name === "ima_save_credentials");
  assert.equal(saveCred._meta.ui.resourceUri, RESOURCE_URI);
  assert.deepEqual(saveCred.inputSchema.properties && Object.keys(saveCred.inputSchema.properties), ["clientId", "apiKey"]);
  const entryRes = entry.inputSchema;
  assert.equal(entryRes.type, "object");
  assert.deepEqual(entryRes.properties, {});
});

test("资源: resources/list 与 resources/read 返回内联 app.js 的 HTML", async () => {
  const server = createServer({ ima: fakeIma() });
  const list = await callRpc(server, "resources/list", {});
  assert.equal(list.result.resources[0].uri, RESOURCE_URI);
  assert.equal(list.result.resources[0].mimeType, MIME);

  const read = await callRpc(server, "resources/read", { uri: RESOURCE_URI });
  const content = read.result.contents[0];
  assert.equal(content.uri, RESOURCE_URI);
  assert.equal(content.mimeType, MIME);
  assert.deepEqual(content._meta["qoder/ui"], { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" });
  assert.match(content.text, /<!doctype html>/i);
  assert.ok(content.text.includes("<title>IMA 工作台</title>"));
  assert.ok(content.text.includes("window.__IMA_PREVIEW__"), "app.js 应已内联");
  assert.ok(!content.text.includes("/*__APP_JS__*/"), "占位符应被替换");
  assert.ok(!content.text.includes("</script>\n<script>\n/* IMA 工作台"), "app.js 内不得出现未转义的 </script>");

  const bad = await callRpc(server, "resources/read", { uri: "ui://other/x.html" });
  assert.equal(bad.error.code, -32602);
});

test("工具: open_ima_workbench 与未知工具", async () => {
  const server = createServer({ ima: fakeIma() });
  const r = await callTool(server, "open_ima_workbench", {});
  assert.equal(structured(r).ok, true);
  assert.equal(structured(r).opened, true);

  const bad = await callRpc(server, "tools/call", { name: "ima_no_such_tool", arguments: {} });
  assert.equal(bad.error.code, -32601);
});

test("工具: get-app-data 读取 IMA 凭证（仅 ima-settings）", async () => {
  const server = createServer({ ima: fakeIma() });
  const r = await callTool(server, "get-app-data", { key: "ima-settings" });
  assert.equal(r.isError, undefined);
  assert.deepEqual(JSON.parse(r.content[0].text), { clientId: "test-client-id", apiKey: "test-api-key" });

  const wrong = await callTool(server, "get-app-data", { key: "other" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /ima-settings/);

  const missing = await callTool(
    createServer({ ima: fakeIma({ readCredentials: () => ({ configured: false, clientId: "", apiKey: "", source: "", envFile: "/home/test/.mskit/.env", envFileExists: false, envOverride: false }) }) }),
    "get-app-data",
    { key: "ima-settings" },
  );
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /未找到 IMA 凭证/);
  assert.match(missing.content[0].text, /\/home\/test\/\.mskit\/\.env/);
  assert.match(missing.content[0].text, /IMA_CLIENT_ID \/ IMA_API_KEY/);
  assert.match(missing.content[0].text, /凭证设置/);
});

test("工具: ima_credentials_status 返回状态 JSON 且不含明文", async () => {
  const server = createServer({ ima: fakeIma() });
  const r = await callTool(server, "ima_credentials_status", {});
  const payload = JSON.parse(r.content[0].text);
  assert.equal(payload.server, "mskit-mcp-imakit");
  assert.equal(payload.envFile, "/home/test/.mskit/.env");
  assert.equal(payload.baseUrl, "https://ima.qq.com");
  assert.equal(payload.clientId.configured, true);
  assert.equal(payload.clientId.source, "/home/test/.mskit/.env : IMA_CLIENT_ID");
  assert.match(payload.clientId.fingerprint, /^[0-9a-f]{8}$/);
  assert.equal(payload.apiKey.configured, true);
  assert.ok(!r.content[0].text.includes("test-client-id") && !r.content[0].text.includes("test-api-key"));
});

test("工具: ima_save_credentials 校验、去除空白并返回脱敏凭证", async () => {
  const ima = fakeIma();
  const server = createServer({ ima });
  const r = await callTool(server, "ima_save_credentials", { clientId: "  new-id  ", apiKey: " new-key " });
  const sc = structured(r);
  assert.equal(sc.ok, true);
  assert.equal(sc.path, "/home/test/.mskit/.env");
  assert.equal(sc.credential.configured, true);
  assert.equal(sc.credential.clientIdMasked, "test********-id");
  assert.equal(r.content[0].text, "凭证已保存到 /home/test/.mskit/.env");
  assert.ok(!JSON.stringify(r).includes("new-id") && !JSON.stringify(r).includes("new-key"));
  assert.deepEqual(apiCalls(ima, "saveCredentials")[0].args, { clientId: "new-id", apiKey: "new-key" });

  const partial = await callTool(server, "ima_save_credentials", { apiKey: "only-key" });
  assert.equal(structured(partial).ok, true);
  assert.deepEqual(apiCalls(ima, "saveCredentials")[1].args, { clientId: "", apiKey: "only-key" });

  const empty = await callTool(server, "ima_save_credentials", { clientId: "   " });
  assert.equal(empty.isError, true);
  assert.match(empty.content[0].text, /请填写 Client ID 或 API Key/);
  assert.equal(apiCalls(ima, "saveCredentials").length, 2, "空输入不应调用保存");

  const injected = await callTool(server, "ima_save_credentials", { clientId: "a\nb" });
  assert.equal(injected.isError, true);
  assert.match(injected.content[0].text, /控制字符/);

  const tooLong = await callTool(server, "ima_save_credentials", { apiKey: "x".repeat(513) });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.content[0].text, /过长/);
  assert.equal(apiCalls(ima, "saveCredentials").length, 2);
});

// ============================================================
// 4. server.mjs 读取类工具
// ============================================================

test("ima_workbench_state: 汇总笔记本、知识库（含可添加与描述补全）", async () => {
  const ima = fakeIma({
    "openapi/note/v1/list_notebook": () => ({
      note_folder_infos: [
        { folder_id: "f1", name: "工作笔记", note_number: "3", folder_type: 0, parent_folder_id: "" },
        { folder_id: "f2", name: "未分类", note_number: 1, folder_type: 2 },
      ],
      is_end: true,
    }),
    "openapi/note/v1/list_note": () => ({
      note_book_list: [
        { note_id: "n1", title: "标题一", summary: "摘要", create_time: "1000", modify_time: "2000", note_ext_info: { folder_id: "f1", folder_name: "工作笔记" } },
      ],
      is_end: false,
      next_cursor: "c2",
    }),
    "openapi/wiki/v1/search_knowledge_base": () => ({
      info_list: [
        { kb_id: "kb1", kb_name: "个人库", content_count: 2, member_count: 1, role_type: "创建者", base_type: "个人知识库", description: null },
        { kb_id: "kb2", kb_name: "订阅库", content_count: 10, member_count: 5, role_type: "普通成员", base_type: "我加入的订阅知识库", description: "现成描述" },
      ],
      is_end: true,
    }),
    "openapi/wiki/v1/get_addable_knowledge_base_list": () => ({
      addable_knowledge_base_list: [{ kb_id: "kb1" }],
      is_end: true,
    }),
    "openapi/wiki/v1/get_knowledge_base": () => ({ infos: { kb1: { description: "补全的描述" } } }),
  });
  const server = createServer({ ima });
  const r = await callTool(server, "ima_workbench_state", {});
  const sc = structured(r);
  assert.equal(sc.configured, true);
  assert.equal(sc.error, null);
  assert.equal(sc.credentialSource, "测试凭证");
  assert.equal(sc.credential.configured, true);
  assert.equal(sc.credential.source, "~/.mskit/.env");
  assert.equal(sc.credential.clientIdMasked, "test********-id");
  assert.equal(sc.notebooks.length, 2);
  assert.deepEqual(sc.notebooks[0], { folderId: "f1", name: "工作笔记", noteCount: 3, folderType: 0, parentFolderId: "" });
  assert.equal(sc.knowledgeBases.length, 2);
  const kb1 = sc.knowledgeBases.find((k) => k.id === "kb1");
  assert.equal(kb1.description, "补全的描述");
  assert.equal(kb1.canAdd, true);
  assert.equal(kb1.contentCount, 2);
  const kb2 = sc.knowledgeBases.find((k) => k.id === "kb2");
  assert.equal(kb2.description, "现成描述");
  assert.equal(kb2.canAdd, false);
  assert.equal(sc.recentNotes.notes[0].noteId, "n1");
  assert.equal(sc.recentNotes.notes[0].folderName, "工作笔记");
  assert.equal(sc.recentNotes.hasMore, true);
  assert.equal(sc.recentNotes.nextCursor, "c2");

  // refresh:true 清空凭证缓存
  await callTool(server, "ima_workbench_state", { refresh: true });
  assert.equal(ima.invalidated, 1);

  // 全部失败 → configured false 且给出错误
  const failing = fakeIma({
    "openapi/note/v1/list_notebook": () => ({ __throw: new ImaError("未找到 IMA 凭证：请配置", { kind: "unconfigured" }) }),
    "openapi/note/v1/list_note": () => ({ __throw: new ImaError("未找到 IMA 凭证：请配置", { kind: "unconfigured" }) }),
    "openapi/wiki/v1/search_knowledge_base": () => ({ __throw: new ImaError("未找到 IMA 凭证：请配置", { kind: "unconfigured" }) }),
    credentialInfo: () => ({
      configured: false,
      source: "",
      envFile: "/home/test/.mskit/.env",
      envFileExists: false,
      envOverride: false,
      clientIdMasked: "",
      apiKeyMasked: "",
      clientIdMissing: true,
      apiKeyMissing: true,
    }),
  });
  const r2 = await callTool(createServer({ ima: failing }), "ima_workbench_state", {});
  const sc2 = structured(r2);
  assert.equal(sc2.configured, false);
  assert.match(sc2.error, /未找到 IMA 凭证/);
  assert.equal(sc2.credential.configured, false);
  assert.equal(sc2.credential.envFile, "/home/test/.mskit/.env");
  assert.deepEqual(sc2.notebooks, []);
  assert.deepEqual(sc2.knowledgeBases, []);
});

test("ima_list_notes / ima_search_notes: 参数映射、归一化、高亮与翻页限制", async () => {
  const ima = fakeIma({
    "openapi/note/v1/list_note": (body) => ({
      note_book_list: [
        { note_id: "n1", title: "标题一", summary: "摘要一", create_time: "1000", modify_time: "2000", note_ext_info: { folder_id: "f1", folder_name: "工作笔记" } },
        { note_id: "n2", title: "", summary: "", create_time: 0, modify_time: 0, folder_id: "f2", folder_name: "未分类" },
      ],
      is_end: false,
      next_cursor: "cur2",
    }),
    "openapi/note/v1/search_note": (body) => ({
      search_note_infos: [
        { note_book_info: { note_id: "n9", title: "关键词标题", summary: "", create_time: "5", modify_time: "6", note_ext_info: { folder_id: "f1", folder_name: "工作笔记" } }, highlightInfo: { doc_title: "<em>关键词</em>标题" } },
      ],
      is_end: false,
    }),
  });
  const server = createServer({ ima });
  const r = await callTool(server, "ima_list_notes", { folderId: "f1", sortType: 2, cursor: "c1", limit: 99 });
  const sc = structured(r);
  assert.equal(sc.notes.length, 2);
  assert.equal(sc.notes[0].noteId, "n1");
  assert.equal(sc.notes[0].folderName, "工作笔记");
  assert.equal(sc.notes[1].title, "未命名笔记");
  assert.equal(sc.hasMore, true);
  assert.equal(sc.nextCursor, "cur2");
  const body = apiCalls(ima, "openapi/note/v1/list_note")[0].body;
  assert.deepEqual(body, { folder_id: "f1", sort_type: 2, cursor: "c1", limit: 20 });

  const s = await callTool(server, "ima_search_notes", { query: "关键词", searchType: 0, start: 0, end: 20 });
  const ssc = structured(s);
  assert.equal(ssc.notes[0].highlight, "<em>关键词</em>标题");
  assert.equal(ssc.hasMore, true);
  assert.equal(ssc.nextStart, 20);
  const sBody = apiCalls(ima, "openapi/note/v1/search_note")[0].body;
  assert.deepEqual(sBody, { search_type: 0, query_info: { title: "关键词" }, start: 0, end: 20 });

  await callTool(server, "ima_search_notes", { query: "正文词", searchType: 1, start: 20, end: 40 });
  const sBody2 = apiCalls(ima, "openapi/note/v1/search_note")[1].body;
  assert.deepEqual(sBody2.query_info, { content: "正文词" });
  assert.equal(sBody2.search_type, 1);

  const tooWide = await callTool(server, "ima_search_notes", { query: "x", start: 0, end: 25 });
  assert.equal(tooWide.isError, true);
  assert.match(tooWide.content[0].text, /不能超过 20/);

  const empty = await callTool(server, "ima_search_notes", { query: "   " });
  assert.equal(empty.isError, true);
});

test("ima_get_note / ima_create_note / ima_append_note", async () => {
  const ima = fakeIma({
    "openapi/note/v1/get_doc_content": (body) => ({ content: `# 内容 for ${body.note_id}` }),
    "openapi/note/v1/import_doc": (body) => ({ note_id: "n-new" }),
    "openapi/note/v1/append_doc": (body) => ({ note_id: body.note_id }),
  });
  const server = createServer({ ima });

  const got = await callTool(server, "ima_get_note", { noteId: "n1" });
  assert.deepEqual(structured(got), { ok: true, noteId: "n1", content: "# 内容 for n1" });
  assert.deepEqual(apiCalls(ima, "openapi/note/v1/get_doc_content")[0].body, { note_id: "n1", target_content_format: 0 });

  const created = await callTool(server, "ima_create_note", { title: "  新  笔记  ", content: "正文段落", folderId: "f1" });
  assert.deepEqual(structured(created), { ok: true, noteId: "n-new", title: "新 笔记" });
  assert.deepEqual(apiCalls(ima, "openapi/note/v1/import_doc")[0].body, {
    content_format: 1, content: "# 新 笔记\n\n正文段落", folder_id: "f1",
  });

  await callTool(server, "ima_create_note", { title: "只有标题" });
  assert.deepEqual(apiCalls(ima, "openapi/note/v1/import_doc")[1].body, { content_format: 1, content: "# 只有标题\n" });

  const loneSurrogate = await callTool(server, "ima_create_note", { title: "bad\uD800title" });
  assert.equal(loneSurrogate.isError, true);
  assert.match(loneSurrogate.content[0].text, /孤立代理项/);
  assert.equal(apiCalls(ima, "openapi/note/v1/import_doc").length, 2, "非法文本不应发起写入请求");

  const nul = await callTool(server, "ima_create_note", { title: "a\u0000b" });
  assert.equal(nul.isError, true);
  assert.match(nul.content[0].text, /U\+0000/);

  const appended = await callTool(server, "ima_append_note", { noteId: "n1", content: "  追加一段  " });
  assert.deepEqual(structured(appended), { ok: true, noteId: "n1" });
  assert.deepEqual(apiCalls(ima, "openapi/note/v1/append_doc")[0].body, { note_id: "n1", content_format: 1, content: "\n\n追加一段" });

  const emptyAppend = await callTool(server, "ima_append_note", { noteId: "n1", content: "   " });
  assert.equal(emptyAppend.isError, true);
  assert.match(emptyAppend.content[0].text, /追加内容不能为空/);
});

test("ima_list_knowledge_bases / ima_list_knowledge / ima_search_knowledge", async () => {
  const ima = fakeIma({
    "openapi/wiki/v1/search_knowledge_base": () => ({
      info_list: [{ kb_id: "kb1", kb_name: "个人库", description: "d", role_type: "创建者", content_count: 1 }],
      is_end: true,
    }),
    "openapi/wiki/v1/get_addable_knowledge_base_list": () => ({ addable_knowledge_base_list: [{ kb_id: "kb1" }], is_end: true }),
    "openapi/wiki/v1/get_knowledge_list": (body) => ({
      knowledge_list: [
        { media_id: "f1", title: "文件夹", media_type: 99, parent_folder_id: "kb1" },
        { media_id: "m1", title: "文档.md", media_type: 7, parent_folder_id: "kb1" },
      ],
      current_path: [{ folder_id: "kb1", name: "根" }, { folder_id: "f1", name: "文件夹" }],
      is_end: false,
      next_cursor: "next",
    }),
    "openapi/wiki/v1/search_knowledge": () => ({
      info_list: [{ media_id: "m2", title: "命中条目", media_type: 7, highlight_content: "含<em>关键词</em>片段" }],
      is_end: true,
    }),
  });
  const server = createServer({ ima });

  const kbs = await callTool(server, "ima_list_knowledge_bases", { query: "个人" });
  assert.equal(structured(kbs).knowledgeBases.length, 1);
  assert.equal(apiCalls(ima, "openapi/wiki/v1/search_knowledge_base")[0].body.query, "个人");

  const listed = await callTool(server, "ima_list_knowledge", { knowledgeBaseId: "kb1", folderId: "f1", limit: 200, cursor: "c" });
  const lsc = structured(listed);
  assert.equal(lsc.items.length, 2);
  assert.equal(lsc.items[0].isFolder, true);
  assert.equal(lsc.items[1].isFolder, false);
  assert.equal(lsc.items[1].mediaType, 7);
  assert.deepEqual(lsc.path, [{ folderId: "kb1", name: "根" }, { folderId: "f1", name: "文件夹" }]);
  assert.equal(lsc.hasMore, true);
  assert.equal(lsc.nextCursor, "next");
  assert.equal(lsc.knowledgeBaseId, "kb1");
  assert.equal(lsc.folderId, "f1");
  assert.deepEqual(apiCalls(ima, "openapi/wiki/v1/get_knowledge_list")[0].body, { knowledge_base_id: "kb1", cursor: "c", limit: 50, folder_id: "f1" });

  await callTool(server, "ima_list_knowledge", { knowledgeBaseId: "kb1" });
  const rootBody = apiCalls(ima, "openapi/wiki/v1/get_knowledge_list")[1].body;
  assert.equal("folder_id" in rootBody, false, "根目录请求不应携带 folder_id");

  const searched = await callTool(server, "ima_search_knowledge", { knowledgeBaseId: "kb1", query: "关键词" });
  const ssc = structured(searched);
  assert.equal(ssc.items[0].highlight, "含<em>关键词</em>片段");
  assert.equal(ssc.items[0].mediaId, "m2");
  assert.equal(ssc.hasMore, false);
  assert.deepEqual(apiCalls(ima, "openapi/wiki/v1/search_knowledge")[0].body, { knowledge_base_id: "kb1", query: "关键词", cursor: "" });
});

test("ima_get_media / ima_read_media: 笔记、文本、二进制、无链接与 220030", async () => {
  const mediaMap = {
    "note-media": { media_type: 11, notebook_ext_info: { notebook_id: "n7" } },
    "doc-media": { media_type: 7, url_info: { url: "https://cdn.example/d.md", headers: { "X-IMA-Sign": "ok" } } },
    "pdf-media": { media_type: 1, url_info: { url: "https://cdn.example/d.pdf", headers: {} } },
    "nolink": { media_type: 1, url_info: { url: "" } },
    "sub-media": { __throw: new ImaError("没有权限通过skill获取订阅知识库的文件，请前往ima客户端尝试（code 220030）", { code: 220030, kind: "business" }) },
  };
  const ima = fakeIma({
    "openapi/wiki/v1/get_media_info": (body) => mediaMap[body.media_id],
    "openapi/note/v1/get_doc_content": (body) => ({ content: `正文 ${body.note_id}` }),
    fetchUrlText: (url) => (url.endsWith(".md")
      ? { kind: "text", contentType: "text/markdown", text: "# doc", truncated: false, bytes: 5 }
      : { kind: "binary", contentType: "application/pdf", size: 42 }),
  });
  const server = createServer({ ima });

  const gm = await callTool(server, "ima_get_media", { mediaId: "note-media" });
  assert.deepEqual(structured(gm), { ok: true, mediaType: 11, noteId: "n7", noteContent: "正文 n7", warning: "" });

  const noteRead = await callTool(server, "ima_read_media", { mediaId: "note-media" });
  assert.deepEqual(structured(noteRead), { ok: true, kind: "note", noteId: "n7", content: "正文 n7" });

  const textRead = await callTool(server, "ima_read_media", { mediaId: "doc-media" });
  const tsc = structured(textRead);
  assert.equal(tsc.kind, "text");
  assert.equal(tsc.text, "# doc");
  assert.equal(tsc.mediaType, 7);
  const fetchCall = ima.calls.find((c) => c.apiPath === "fetchUrlText");
  assert.equal(fetchCall.url, "https://cdn.example/d.md");
  assert.deepEqual(fetchCall.headers, { "X-IMA-Sign": "ok" }, "只透传 IMA 随链接下发的 headers");

  const binRead = await callTool(server, "ima_read_media", { mediaId: "pdf-media" });
  const bsc = structured(binRead);
  assert.equal(bsc.kind, "binary");
  assert.equal(bsc.contentType, "application/pdf");
  assert.equal(bsc.size, 42);

  const noLink = await callTool(server, "ima_read_media", { mediaId: "nolink" });
  assert.equal(noLink.isError, true);
  assert.match(noLink.content[0].text, /没有可访问的原文链接/);

  const sub = await callTool(server, "ima_read_media", { mediaId: "sub-media" });
  assert.equal(sub.isError, true);
  assert.match(sub.content[0].text, /220030/);
  assert.equal(sub.structuredContent.code, 220030);
});

test("ima_add_urls: 校验链接、拒绝视频站、目录回退、结果归一化", async () => {
  const ima = fakeIma({
    "openapi/wiki/v1/import_urls": () => ({
      results: {
        "https://example.com/a": { url: "https://example.com/a", ret_code: 0 },
        "https://example.com/b": { url: "https://example.com/b", ret_code: 40001 },
      },
    }),
  });
  const server = createServer({ ima });
  const r = await callTool(server, "ima_add_urls", { knowledgeBaseId: "kb1", urls: ["https://example.com/a", "https://example.com/b"] });
  const sc = structured(r);
  assert.equal(sc.succeeded, 1);
  assert.equal(sc.failed, 1);
  assert.equal(sc.results[1].ok, false);
  assert.match(r.content[0].text, /1 个失败/);
  assert.deepEqual(apiCalls(ima, "openapi/wiki/v1/import_urls")[0].body, {
    knowledge_base_id: "kb1", folder_id: "kb1", urls: ["https://example.com/a", "https://example.com/b"],
  });

  await callTool(server, "ima_add_urls", { knowledgeBaseId: "kb1", folderId: "f9", urls: ["https://mp.weixin.qq.com/s/abc"] });
  assert.equal(apiCalls(ima, "openapi/wiki/v1/import_urls")[1].body.folder_id, "f9");

  const bili = await callTool(server, "ima_add_urls", { knowledgeBaseId: "kb1", urls: ["https://www.bilibili.com/video/BV1xx"] });
  assert.equal(bili.isError, true);
  assert.match(bili.content[0].text, /视频网页暂不支持/);
  assert.equal(apiCalls(ima, "openapi/wiki/v1/import_urls").length, 2, "被拒绝的链接不应发起请求");

  const yt = await callTool(server, "ima_add_urls", { knowledgeBaseId: "kb1", urls: ["https://youtu.be/abc"] });
  assert.equal(yt.isError, true);

  const ftp = await callTool(server, "ima_add_urls", { knowledgeBaseId: "kb1", urls: ["ftp://example.com/x"] });
  assert.equal(ftp.isError, true);
  assert.match(ftp.content[0].text, /只支持 http\/https/);

  const bad = await callTool(server, "ima_add_urls", { knowledgeBaseId: "kb1", urls: ["not a url"] });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /链接格式不正确/);

  const tooMany = await callTool(server, "ima_add_urls", { knowledgeBaseId: "kb1", urls: Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`) });
  assert.equal(tooMany.isError, true);
  assert.match(tooMany.content[0].text, /1–10/);
});

test("ima_add_note_to_kb: 以笔记类型加入知识库", async () => {
  const ima = fakeIma({ "openapi/wiki/v1/add_knowledge": () => ({ media_id: "m-new" }) });
  const server = createServer({ ima });
  const r = await callTool(server, "ima_add_note_to_kb", { noteId: "n1", title: "我的笔记", knowledgeBaseId: "kb1" });
  assert.deepEqual(structured(r), { ok: true, mediaId: "m-new", title: "我的笔记" });
  assert.deepEqual(apiCalls(ima, "openapi/wiki/v1/add_knowledge")[0].body, {
    media_type: 11,
    note_info: { content_id: "n1" },
    title: "我的笔记",
    knowledge_base_id: "kb1",
  });
});

// ============================================================
// 5. server.mjs 上传会话
// ============================================================

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1, 2, 3]);
const b64 = (buf) => Buffer.from(buf).toString("base64");

async function uploadAll(server, { uploadId, name, buffer, contentType, chunkSize = 512 * 1024 }) {
  let offset = 0;
  let lastSc = null;
  while (offset < buffer.length) {
    const end = Math.min(offset + chunkSize, buffer.length);
    const r = await callTool(server, "ima_upload_chunk", {
      uploadId, name, size: buffer.length, contentType, offset, data: b64(buffer.subarray(offset, end)), last: end >= buffer.length,
    });
    if (r.isError) return { error: r };
    lastSc = structured(r);
    offset = end;
  }
  return { sc: lastSc };
}

test("上传: 分块拼装 → 预检 → 同名检查 → create_media → COS → add_knowledge", async () => {
  let repeatedFlag = false;
  const ima = fakeIma({
    "openapi/wiki/v1/check_repeated_names": (body) => ({ results: [{ name: body.params[0].name, is_repeated: repeatedFlag ? 1 : 0 }] }),
    "openapi/wiki/v1/create_media": () => ({
      media_id: "m-created",
      cos_credential: { cos_key: "kb/c1.png", secret_id: "a", secret_key: "b", token: "t", bucket_name: "bkt", region: "ap-shanghai" },
    }),
    "openapi/wiki/v1/add_knowledge": (body) => ({ media_id: body.media_id || "m-created" }),
  });
  const server = createServer({ ima });

  // 多块上传（每块 5 字节）
  const up = await uploadAll(server, { uploadId: "up_flow_0001", name: "图片.png", buffer: PNG_BYTES, contentType: "image/png", chunkSize: 5 });
  assert.ok(up.sc, JSON.stringify(up));
  assert.equal(up.sc.complete, true);
  assert.equal(up.sc.received, PNG_BYTES.length);

  const commit = await callTool(server, "ima_upload_commit", { uploadId: "up_flow_0001", knowledgeBaseId: "kb1" });
  const sc = structured(commit);
  assert.equal(sc.status, "done");
  assert.equal(sc.fileName, "图片.png");
  assert.equal(sc.originalName, "图片.png");
  assert.equal(sc.renamed, false);
  assert.equal(sc.mediaId, "m-created");
  assert.equal(sc.mediaType, 9);
  assert.equal(sc.size, PNG_BYTES.length);

  const order = ima.calls.filter((c) => ["openapi/wiki/v1/check_repeated_names", "openapi/wiki/v1/create_media", "uploadToCos", "openapi/wiki/v1/add_knowledge"].includes(c.apiPath)).map((c) => c.apiPath);
  assert.deepEqual(order, [
    "openapi/wiki/v1/check_repeated_names",
    "openapi/wiki/v1/create_media",
    "uploadToCos",
    "openapi/wiki/v1/add_knowledge",
  ]);
  assert.deepEqual(apiCalls(ima, "openapi/wiki/v1/check_repeated_names")[0].body, {
    knowledge_base_id: "kb1", params: [{ name: "图片.png", media_type: 9 }],
  });
  assert.deepEqual(apiCalls(ima, "openapi/wiki/v1/create_media")[0].body, {
    file_name: "图片.png", file_size: PNG_BYTES.length, content_type: "image/png", knowledge_base_id: "kb1", file_ext: "png",
  });
  const cosCall = ima.calls.find((c) => c.apiPath === "uploadToCos");
  assert.ok(cosCall.args.buffer.equals(PNG_BYTES));
  assert.equal(cosCall.args.contentType, "image/png");
  assert.equal(cosCall.args.credential.cos_key, "kb/c1.png");
  assert.deepEqual(apiCalls(ima, "openapi/wiki/v1/add_knowledge")[0].body, {
    media_type: 9,
    media_id: "m-created",
    title: "图片.png",
    knowledge_base_id: "kb1",
    file_info: { cos_key: "kb/c1.png", file_size: PNG_BYTES.length, file_name: "图片.png" },
  });

  // 同名：needsConfirm 保留会话；带 onRepeated:'keep' 重试自动重命名
  repeatedFlag = true;
  const up2 = await uploadAll(server, { uploadId: "up_flow_0002", name: "图片.png", buffer: PNG_BYTES, contentType: "image/png" });
  assert.ok(up2.sc);
  const first = await callTool(server, "ima_upload_commit", { uploadId: "up_flow_0002", knowledgeBaseId: "kb1" });
  const fsc = structured(first);
  assert.equal(fsc.status, "needsConfirm");
  assert.equal(fsc.repeated, true);
  assert.equal(fsc.fileName, "图片.png");
  assert.equal(fsc.mediaType, 9);
  assert.equal(apiCalls(ima, "openapi/wiki/v1/create_media").length, 1, "needsConfirm 时不得创建媒体");

  // 会话应仍存活
  const keep = await callTool(server, "ima_upload_commit", { uploadId: "up_flow_0002", knowledgeBaseId: "kb1", onRepeated: "keep" });
  const ksc = structured(keep);
  assert.equal(ksc.status, "done");
  assert.equal(ksc.renamed, true);
  assert.match(ksc.fileName, /^图片_\d{14}\.png$/);
  assert.equal(ksc.originalName, "图片.png");
  const addBody = apiCalls(ima, "openapi/wiki/v1/add_knowledge")[1].body;
  assert.equal(addBody.title, ksc.fileName);
  assert.equal(addBody.file_info.file_name, ksc.fileName);

  // 提交成功后会话被清理
  const again = await callTool(server, "ima_upload_commit", { uploadId: "up_flow_0002", knowledgeBaseId: "kb1" });
  assert.equal(again.isError, true);
  assert.match(again.content[0].text, /上传会话不存在/);
});

test("上传: 预检失败删除会话；中止上传；分块校验与错误", async () => {
  const ima = fakeIma({});
  const server = createServer({ ima });

  // 视频被预检拒绝且会话清理
  const bad = await uploadAll(server, { uploadId: "up_video_001", name: "clip.mp4", buffer: Buffer.from([1, 2, 3, 4]), contentType: "video/mp4" });
  assert.ok(bad.sc);
  const rej = await callTool(server, "ima_upload_commit", { uploadId: "up_video_001", knowledgeBaseId: "kb1" });
  assert.equal(rej.isError, true);
  assert.match(rej.content[0].text, /不支持上传视频/);
  const after = await callTool(server, "ima_upload_commit", { uploadId: "up_video_001", knowledgeBaseId: "kb1" });
  assert.match(after.content[0].text, /上传会话不存在/);

  // 图片签名不匹配 → 失败
  const fakePng = Buffer.from("this is not a png file");
  await uploadAll(server, { uploadId: "up_fake_010", name: "x.png", buffer: fakePng, contentType: "image/png" });
  const badPng = await callTool(server, "ima_upload_commit", { uploadId: "up_fake_010", knowledgeBaseId: "kb1" });
  assert.equal(badPng.isError, true);
  assert.match(badPng.content[0].text, /图片签名无效/);

  // 未传完就提交
  await callTool(server, "ima_upload_chunk", { uploadId: "up_part_011", name: "a.md", size: 10, offset: 0, data: b64("abcd"), last: false });
  const notDone = await callTool(server, "ima_upload_commit", { uploadId: "up_part_011", knowledgeBaseId: "kb1" });
  assert.equal(notDone.isError, true);
  assert.match(notDone.content[0].text, /尚未传输完成/);
  const aborted = await callTool(server, "ima_upload_abort", { uploadId: "up_part_011" });
  assert.equal(structured(aborted).ok, true);
  const gone = await callTool(server, "ima_upload_commit", { uploadId: "up_part_011", knowledgeBaseId: "kb1" });
  assert.match(gone.content[0].text, /上传会话不存在/);

  // 分块参数校验
  const off0 = await callTool(server, "ima_upload_chunk", { uploadId: "up_bad_0123", name: "a.md", size: 4, offset: 2, data: b64("ab"), last: false });
  assert.match(off0.content[0].text, /首块 offset 必须为 0/);
  const badId = await callTool(server, "ima_upload_chunk", { uploadId: "x", name: "a.md", size: 4, offset: 0, data: b64("ab"), last: false });
  assert.match(badId.content[0].text, /uploadId/);
  const badB64 = await callTool(server, "ima_upload_chunk", { uploadId: "up_bad_0124", name: "a.md", size: 4, offset: 0, data: "not base64!!", last: false });
  assert.match(badB64.content[0].text, /base64/);
  const emptyChunk = await callTool(server, "ima_upload_chunk", { uploadId: "up_bad_0125", name: "a.md", size: 4, offset: 0, data: "", last: false });
  assert.match(emptyChunk.content[0].text, /分块数据为空/);

  const first = await callTool(server, "ima_upload_chunk", { uploadId: "up_seq_013", name: "a.md", size: 10, offset: 0, data: b64("abcd"), last: false });
  assert.equal(structured(first).received, 4);
  const gap = await callTool(server, "ima_upload_chunk", { uploadId: "up_seq_013", name: "a.md", size: 10, offset: 3, data: b64("x"), last: false });
  assert.match(gap.content[0].text, /offset 不连续/);
  const nameChange = await callTool(server, "ima_upload_chunk", { uploadId: "up_seq_013", name: "b.md", size: 10, offset: 4, data: b64("xxxxxx"), last: true });
  assert.match(nameChange.content[0].text, /不一致/);
  const overflow = await callTool(server, "ima_upload_chunk", { uploadId: "up_seq_013", name: "a.md", size: 10, offset: 4, data: b64("0123456789"), last: false });
  assert.match(overflow.content[0].text, /超过声明大小/);
  const shortLast = await callTool(server, "ima_upload_chunk", { uploadId: "up_seq_013", name: "a.md", size: 10, offset: 4, data: b64("012"), last: true });
  assert.match(shortLast.content[0].text, /大小不一致/);
  const tooBigSize = await callTool(server, "ima_upload_chunk", { uploadId: "up_huge_014", name: "a.md", size: MAX_UPLOAD_BYTES + 1, offset: 0, data: "", last: false });
  assert.match(tooBigSize.content[0].text, /上限/);

  // 笔记（media_type 11）不走同名检查，直接从 add_knowledge 返回 media_id
  const imaNote = fakeIma({
    "openapi/wiki/v1/check_repeated_names": () => ({ results: [{ name: "说明.md", is_repeated: false }] }),
    "openapi/wiki/v1/create_media": () => ({
      media_id: "m2", cos_credential: { cos_key: "k2.md", secret_id: "a", secret_key: "b", token: "t", bucket_name: "bkt", region: "r" },
    }),
    "openapi/wiki/v1/add_knowledge": () => ({ media_id: "m2-final" }),
  });
  const s2 = createServer({ ima: imaNote });
  await uploadAll(s2, { uploadId: "up_note_015", name: "说明.md", buffer: Buffer.from("# 说明\n正文"), contentType: "text/markdown" });
  const doneNote = await callTool(s2, "ima_upload_commit", { uploadId: "up_note_015", knowledgeBaseId: "kb1", folderId: "f1" });
  const nsc = structured(doneNote);
  assert.equal(nsc.status, "done");
  assert.equal(nsc.mediaId, "m2-final");
  assert.equal(nsc.mediaType, 7);
  assert.equal(apiCalls(imaNote, "openapi/wiki/v1/add_knowledge")[0].body.folder_id, "f1");
  assert.equal(apiCalls(imaNote, "openapi/wiki/v1/create_media")[0].body.file_ext, "md");
});

test("上传: 同名检查仅针对支持重名的类型（音频跳过）", async () => {
  const ima = fakeIma({
    "openapi/wiki/v1/create_media": () => ({
      media_id: "m-a", cos_credential: { cos_key: "k.mp3", secret_id: "a", secret_key: "b", token: "t", bucket_name: "bkt", region: "r" },
    }),
    "openapi/wiki/v1/add_knowledge": () => ({ media_id: "m-a" }),
  });
  const server = createServer({ ima });
  const audio = Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]);
  const up = await uploadAll(server, { uploadId: "up_audio_016", name: "voice.mp3", buffer: audio, contentType: "audio/mpeg" });
  assert.ok(up.sc);
  const done = await callTool(server, "ima_upload_commit", { uploadId: "up_audio_016", knowledgeBaseId: "kb1" });
  assert.equal(structured(done).status, "done");
  assert.equal(structured(done).mediaType, 15);
  assert.equal(apiCalls(ima, "openapi/wiki/v1/check_repeated_names").length, 0);
});
