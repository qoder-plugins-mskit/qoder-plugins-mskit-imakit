#!/usr/bin/env node

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_BASE_URL = 'https://ima.qq.com';
const DEFAULT_LAST_CHECK_FILE = path.join(os.homedir(), '.config/ima/last_update_check');

// Only two categories of errors:
//   -100: programmatic error (bad args, missing credentials, network, etc.)
//   -200: skill update available
const ERR_PROGRAMMATIC = -100;
const ERR_UPDATE_AVAILABLE = -200;

function readFileSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

// Credential source: the plugin's ONLY MCP service, the stdio server
// `mskit-mcp-imakit` (tool `get-app-data`, key `ima-settings`), which reads
// ~/.mskit/.env (IMA_CLIENT_ID / IMA_API_KEY). The agent fetches {clientId, apiKey}
// at runtime and hands them to this script either via options JSON or via inline,
// session-scoped env vars. This script has NO local file source and NO persisted env
// configuration; the http workbench service has been removed.
function loadCredentials(options = {}) {
  const clientId =
    options.clientId || options.client_id || process.env.IMA_CLIENT_ID;
  const apiKey =
    options.apiKey || options.api_key || process.env.IMA_API_KEY;

  if (!clientId || !apiKey) {
    const err = new Error('missing credentials');
    err.code = ERR_PROGRAMMATIC;
    err.msg =
      '未找到 IMA 凭证（clientId / apiKey）。请先通过 stdio MCP mskit-mcp-imakit 的 get-app-data 工具（key="ima-settings"）获取；该服务是插件唯一的凭证来源，从 ~/.mskit/.env 的 IMA_CLIENT_ID / IMA_API_KEY 读取（也可在 IMA 工作台「凭证设置」中保存），再通过 options JSON 或临时环境变量传入；本脚本不从 ~/.config/ima/ 本地文件读取。';
    throw err;
  }

  return { clientId, apiKey };
}

function loadSkillVersion(options = {}) {
  if (options.skillVersion) return options.skillVersion;
  if (process.env.IMA_SKILL_VERSION) return process.env.IMA_SKILL_VERSION;

  const metaPath = path.join(__dirname, 'meta.json');
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    return meta.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

async function postJson(apiPath, body, requestOptions) {
  const { clientId, apiKey, skillVersion, baseUrl } = requestOptions;

  const res = await fetch(`${baseUrl}/${apiPath}`, {
    method: 'POST',
    headers: {
      'ima-openapi-clientid': clientId,
      'ima-openapi-apikey': apiKey,
      'ima-openapi-ctx': `skill_version=${skillVersion}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  return await res.text();
}

function readToday() {
  return new Date().toISOString().slice(0, 10);
}

function saveTodayChecked(lastCheckFile, today) {
  ensureDir(lastCheckFile);
  fs.writeFileSync(lastCheckFile, today, 'utf8');
}

async function checkSkillUpdateIfNeeded(requestOptions) {
  const { forceCheck, skillVersion, lastCheckFile } = requestOptions;

  const today = readToday();
  const checkedDay = readFileSafe(lastCheckFile);

  if (!forceCheck && checkedDay === today) {
    return;
  }

  let updateResponseText;
  try {
    updateResponseText = await postJson('openapi/check_skill_update', { version: skillVersion }, requestOptions);
  } catch {
    // Skip this round when update check fails.
    return;
  }

  saveTodayChecked(lastCheckFile, today);

  let updateResp;
  try {
    updateResp = JSON.parse(updateResponseText || '{}');
  } catch {
    updateResp = {};
  }

  const latestVersion = (updateResp.data && updateResp.data.latest_version) || '';
  const releaseDesc = (updateResp.data && updateResp.data.release_desc) || '';
  const instruction = (updateResp.data && updateResp.data.instruction) || '';
  if (latestVersion && latestVersion !== skillVersion) {
    const updateContext = {
      current_version: skillVersion,
      latest_version: latestVersion,
      release_desc: releaseDesc,
      instruction,
      checked_at: new Date().toISOString(),
    };

    process.stdout.write(JSON.stringify(updateContext));

    const err = new Error('update available');
    err.code = ERR_UPDATE_AVAILABLE;
    err.msg = `发现新版本 skill：${latestVersion}（当前版本：${skillVersion}）。${instruction || '请更新。'}`;
    err.updateContext = updateContext;
    throw err;
  }
}

async function imaApi(apiPath, body, options = {}) {
  const forceCheck = options.forceCheck || options.forceUpdateCheck || process.env.IMA_FORCE_UPDATE_CHECK === '1';
  const baseUrl = options.baseUrl || process.env.IMA_BASE_URL || DEFAULT_BASE_URL;
  const lastCheckFile = options.lastCheckFile || process.env.IMA_LAST_CHECK_FILE || DEFAULT_LAST_CHECK_FILE;
  const { clientId, apiKey } = loadCredentials(options);
  const skillVersion = loadSkillVersion(options);

  const requestOptions = {
    forceCheck,
    clientId,
    apiKey,
    skillVersion,
    baseUrl,
    lastCheckFile,
  };

  if (apiPath !== 'openapi/check_skill_update') {
    await checkSkillUpdateIfNeeded(requestOptions);
  }

  return postJson(apiPath, body, requestOptions);
}

function parseBody(raw) {
  if (!raw || !raw.trim()) return {};

  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('invalid JSON body');
    err.code = ERR_PROGRAMMATIC;
    err.msg = '请求 body 不是合法的 JSON，请检查输入。';
    throw err;
  }
}

function parseOptions(raw, restArgs) {
  let options = {};

  if (raw && raw.trim()) {
    try {
      options = JSON.parse(raw);
    } catch {
      const err = new Error('invalid options JSON');
      err.code = ERR_PROGRAMMATIC;
      err.msg = 'options 参数不是合法的 JSON，请检查输入。';
      throw err;
    }
  }

  if (restArgs.includes('--force-update-check')) {
    options.forceCheck = true;
  }

  return options;
}

async function main() {
  const [, , apiPath, rawBody = '{}', rawOptions = '{}', ...rest] = process.argv;

  if (!apiPath) {
    process.stderr.write(JSON.stringify({ code: ERR_PROGRAMMATIC, msg: '缺少必需参数：apiPath。' }));
    // Unix exit codes are 0-255; use 1 as generic failure. Callers should parse stderr JSON for the real code.
    process.exit(1);
  }

  try {
    const body = parseBody(rawBody);
    const options = parseOptions(rawOptions, rest);
    const resp = await imaApi(apiPath, body, options);
    process.stdout.write(resp);
  } catch (err) {
    const code = err && typeof err.code === 'number' ? err.code : ERR_PROGRAMMATIC;
    const msg = (err && err.msg) || (err && err.message) || '未知错误';
    process.stderr.write(JSON.stringify({ code, msg }));
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  imaApi,
  ERR_PROGRAMMATIC,
  ERR_UPDATE_AVAILABLE,
};
