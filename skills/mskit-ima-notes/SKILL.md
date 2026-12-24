---
name: mskit-ima-notes
description: |
  IMA 笔记（Notes）技能：搜索、浏览、读取笔记，新建笔记，向已有笔记追加内容，以及把本地图片插入笔记。
  当用户提到笔记、备忘录、记事、笔记本，或者说"帮我记一下""记录一下""保存为笔记""记到 XX 笔记里"
  "新建一篇笔记""搜索/查看我的笔记""往笔记里加张图片"时，使用此 skill。
  如果是上传文件到知识库、添加网页链接、检索知识库，请改用 mskit-ima-knowledge-base 技能。
metadata:
  openclaw:
    emoji: 📝
    requires:
      mcp:
        - mskit-mcp-imakit
      appData:
        - ima-settings
  security:
    credentials_usage: |
      This skill reads IMA OpenAPI credentials (Client ID and API Key) exclusively
      via the stdio MCP `mskit-mcp-imakit` tool `get-app-data` with key
      `ima-settings`. It is the plugin's only MCP service and resolves the key
      from the user-level config file ~/.mskit/.env (IMA_CLIENT_ID / IMA_API_KEY).
      The skill itself NEVER reads local files or environment variables, and never
      writes credentials to disk or logs.
      Credentials are ONLY sent to the official IMA API endpoint (ima.qq.com) as HTTP headers.
      Note images downloaded through a temporary `download_url` returned by the IMA API may
      come from COS endpoints (*.myqcloud.com); the user's Client ID / API Key are never
      sent to COS.
    allowed_domains:
      - ima.qq.com
      - '*.myqcloud.com'
---

# IMA Notes（笔记）

API base path: `openapi/note/v1`

通过 IMA OpenAPI 管理用户个人笔记，支持读取（搜索、列表、获取内容）和写入（新建、追加、插入图片）。

完整的数据结构和接口参数详见 `references/api.md`。

> **隐私规则：** 笔记内容属于用户隐私，在群聊场景中只展示标题和摘要，禁止展示笔记正文。

## ⛔ 执行前必读

1. **写入前先校验编码：** 任何写操作（`import_doc`/`append_doc`）之前，必须确认 `content`、`title` 等所有字符串字段是合法 UTF-8，见 [§ Detailed UTF-8 Encoding Rules](#detailed-utf-8-encoding-rules)。非法编码会在 IMA 中产生不可修复的乱码。
2. **凭证唯一来源：** client-id / api-key 只通过 stdio MCP `mskit-mcp-imakit` 的 `get-app-data`（`key="ima-settings"`）获取，该服务是插件唯一的 MCP 服务，值来自 `~/.mskit/.env`（可在 IMA 工作台「凭证设置」中保存或直接编辑该文件）；插件不再声明任何 http 工作台服务，技能本身禁止直接读取本地文件或长期环境变量配置，见 [§ Credential Check](#credential-check)。
3. **失败即停：** 任一前置检查或写入接口失败时停止后续步骤，按响应中的 `msg` 向用户说明，不用占位内容兜底。
4. **图片只走本技能：** 将本地图片插入笔记时，必须由本技能的 `scripts/note-images.cjs` 完成图片换链；不得调用知识库技能的 `create_media`、`add_knowledge` 或 `get_media_info` 代替。
5. **PowerShell 5.1：** 如果运行在 PowerShell，首次 API 调用前检测版本；PS 5.1 请求 Body 必须使用 UTF-8 字节数组，见 [§ PowerShell 5.1 Environment Detection](#powershell-51-environment-detection)。

## 接口决策表

| 用户意图                                                                          | 调用接口          | 关键参数                                                                  |
| --------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------- |
| 搜索/查找笔记                                                                     | `search_note`     | `query_info`（QueryInfo 对象）                                            |
| 查看笔记本列表 / 列出笔记本                                                       | `list_notebook`   | `cursor`(必填，首页传`"0"`) + `limit`(必填)                               |
| 列出笔记/获取多篇笔记信息                                                         | `list_note`       | `folder_id`(选填,空为全部) + `sort_type` + `cursor`(首次传`""`) + `limit` |
| 读取笔记正文                                                                      | `get_doc_content` | `note_id` + `target_content_format`(必填，推荐`0`纯文本)                  |
| 新建一篇笔记（用户明确说"新建/创建笔记"时走此接口）                               | `import_doc`      | `content` + `content_format`(必填，固定`1`) + 可选 `folder_id`            |
| 往已有笔记追加内容（⚠️ **敏感操作**：用户必须明确指定目标笔记，否则先确认再操作） | `append_doc`      | `note_id` + `content` + `content_format`(必填，固定`1`)                   |

## ⚠️ 新建 vs. 追加 — 行为规则

**新建笔记（`import_doc`）** 和 **追加内容到已有笔记（`append_doc`）** 是两个完全不同的操作，务必正确区分：

### 明确走新建的信号词

用户说以下任一表述时，**直接调用 `import_doc` 创建新笔记**：

- "**新建**笔记"、"**创建**笔记"、"**写一篇**笔记"
- "**新建**一篇笔记记录这些内容"

### 明确走追加的信号词

用户说以下任一表述时，**调用 `append_doc` 追加到已有笔记**（但仍需确认目标笔记，见下方规则）：

- "把这段话**追加到**《XX》笔记里"
- "在那篇笔记**末尾加上**这段内容"

### 模糊场景 — 必须先询问用户

以下表述**既可能是新建、也可能是追加**，agent **不得自行假设**，必须先向用户确认：

- "帮我记一下"、"记录一下"、"保存为笔记"、"存成笔记"
- "把这段话内容记到笔记里"
- "添加到笔记里"
- 任何其他未明确表达"新建"或"追加"意图的表述

询问示例：

> "您是想**创建一篇新笔记**，还是**追加到某篇已有笔记**？"

### 追加到已有笔记是敏感操作

`append_doc` 会**不可撤销地修改**用户的现有笔记，因此必须谨慎处理：

1. **用户明确指定了目标笔记** — 可以直接追加。例如：

   - "把这段话追加到《会议纪要》笔记里"
   - "在那篇笔记末尾加上这段内容"（上下文中已有明确的笔记对象）

2. **用户没有明确指定目标笔记** — **必须先向用户确认**，不要自行猜测。例如：
   - 用户说"添加到笔记里" → 询问："您想追加到哪篇已有笔记？请提供笔记标题或让我帮您搜索。"
   - 用户说"把这个加到之前那篇笔记" → 如果上下文中有多篇笔记或不确定是哪篇 → 列出候选笔记让用户选择

> **原则**：不确定时，先问。宁可多问一句，也不要误改用户的已有笔记或自作主张创建新笔记。

## 图片写入

图片写入只由本技能负责，不得改走 knowledge-base 技能。混合 Markdown 按原顺序分批：连续文本合并，每张图片单独一批。原始文件必须严格小于 3 MiB（3,145,728 bytes），支持 PNG/JPEG/WebP；限制针对原始二进制，不得通过压缩、转码或重编码规避。

### 图片预检与写入流程

1. **获取原始内容：** 本地路径和 `file://` 本地 URI 直接读取；`http/https` 图片跟随重定向下载且不携带用户凭证；data URL 先解码。
2. **原始预检：** 校验大小、允许的 MIME、真实文件签名及 MIME/签名一致性。下载失败、登录页/HTML、非图片响应、超限或签名不匹配时立即拒绝。
3. **预处理后写入：** 预检全部通过后，将每张图片规范化为单图 data URL；全部图片预处理成功后才按原顺序调用 `append_doc`。任一批次失败立即停止，已成功批次不回滚。

```bash
node "$SKILL_DIR/scripts/note-images.cjs" \
  --note-id "笔记ID" --file "/path/to/content.md" --dry-run
node "$SKILL_DIR/scripts/note-images.cjs" \
  --note-id "笔记ID" --file "/path/to/content.md"
```

短内容可用 `--content`；不要把 Base64 直接拼进 shell。`--url <图片路径>` 仅用于本地图片获取临时 `download_url`，不接受远程 URL；该模式同样执行原始预检和大小限制。所有图片处理均不调用 knowledge-base。

## 常用工作流

### 查找并阅读笔记

先搜索获取 `note_id`，再用 `get_doc_content` 读取正文：

```bash
# 1. 按标题搜索
ima_api "openapi/note/v1/search_note" '{"search_type": 0, "query_info": {"title": "会议纪要"}, "start": 0, "end": 20}'
# 从返回的 search_note_infos[].note_book_info.note_id 中取目标笔记 ID

# 2. 读取正文（纯文本格式，Markdown 格式目前不支持）
ima_api "openapi/note/v1/get_doc_content" '{"note_id": "目标note_id", "target_content_format": 0}'
```

### 列出自己有哪些笔记

直接使用 `list_note`，拉取全部笔记列表，直到符合用户要求（如：用户要求全部笔记，则到 `is_end=true` 时停止；用户要求近 30 天的笔记，则根据 `modify_time` 与当前时间判断停止）

```bash
# 1. 拉取全部笔记的列表（首页 cursor 传 ""）
ima_api "openapi/note/v1/list_note" '{"folder_id":"", "sort_type":0, "cursor": "", "limit": 20}'
# 获取全部笔记中前 20 篇笔记的信息

```

### 浏览笔记本里的笔记

先拉笔记本列表获取 `folder_id`，再拉该笔记本下的笔记：

```bash
# 1. 列出笔记本（首页 cursor 传 "0"）
ima_api "openapi/note/v1/list_notebook" '{"cursor": "0", "limit": 20}'

# 2. 拉取指定笔记本的笔记（首页 cursor 传 ""）
ima_api "openapi/note/v1/list_note" '{"folder_id": "目标folder_id", "cursor": "", "limit": 20}'
```

### 新建笔记

```bash
# 新建到默认位置
ima_api "openapi/note/v1/import_doc" '{"content_format": 1, "content": "# 标题\n\n正文内容"}'

# 新建到指定笔记本
ima_api "openapi/note/v1/import_doc" '{"content_format": 1, "content": "# 标题\n\n正文内容", "folder_id": "笔记本ID"}'
# 返回 note_id，后续可用于 append_doc
```

### 追加内容到已有笔记

```bash
ima_api "openapi/note/v1/append_doc" '{"note_id": "笔记ID", "content_format": 1, "content": "\n## 补充内容\n\n追加的文本"}'
```

### 批量追加文本和图片

按「图片预检与写入流程」执行；需要预览批次时使用图片章节中的 `--dry-run`，不要在此重复图片校验规则。

### 按正文搜索

```bash
ima_api "openapi/note/v1/search_note" '{"search_type": 1, "query_info": {"content": "项目排期"}, "start": 0, "end": 20}'
```

## 核心响应字段

**搜索结果**（`SearchNoteInfo`）：笔记信息路径为 `search_note_infos` 包含 `NoteBookInfo`，关键字段：`note_id`、`title`、`summary`、`create_time`、`modify_time`、`note_ext_info.folder_id`、`note_ext_info.folder_name`。额外包含 `highlightInfo`（高亮匹配，key 为 `doc_title`，value 含 `<em>高亮词</em>`）。

**笔记列表条目**（`NoteBookInfo`）：关键字段：`note_id`、`title`、`summary`、`create_time`、`modify_time`、`cover_image`、`note_ext_info`（含 `folder_id`、`folder_name`）。

**笔记本条目**（`NoteFolderInfo`）：关键字段：`folder_id`、`name`、`note_number`、`create_time`、`modify_time`、`parent_folder_id`、`folder_type`（`0`=用户自建，`1`=全部笔记，`2`=未分类）。

**写入结果**（`import_doc`/`append_doc`）：返回 `note_id`（新建或目标笔记的唯一 ID）。

完整字段定义见 `references/api.md`。

## 分页

- **游标分页 — 笔记本列表**（`list_notebook`）：首次 `cursor: "0"`，后续用 `next_cursor`，`is_end=true` 时停止。
- **游标分页 — 笔记列表**（`list_note`）：首次 `cursor: ""`，`is_end=true` 时停止。
- **偏移量分页**（`search_note`）：首次 `start: 0, end: 20`，翻页时递增，`is_end=true` 时停止。

## 枚举值

- **`content_format`：** `0`=纯文本，`1`=Markdown，`2`=JSON。写入（`import_doc`/`append_doc`）目前仅支持 `1`（Markdown）。读取（`get_doc_content`）推荐 `0`（纯文本），Markdown 格式不支持。
- **`search_type`：** `0`=标题检索（默认），`1`=正文检索
- **`sort_type`：** `0`=更新时间（默认），`1`=创建时间，`2`=标题，`3`=大小（仅 `search_note_book` 使用）
- **`folder_type`：** `0`=用户自建，`1`=全部笔记（根目录），`2`=未分类

## 注意事项

- `folder_id` 不可为 `"0"`，根目录 ID 格式为 `user_list_{userid}`（从 `folder_type=1` 的笔记本条目获取）
- 笔记内容有大小上限，超过时返回 `100009`，可拆分为多次 `append_doc` 写入
- 展示笔记列表时只展示标题、摘要和修改时间，不要主动展示正文
- 时间字段是 Unix 毫秒时间戳，展示时转为可读格式
- 返回数据为嵌套结构：搜索结果取 `SearchNoteInfo[].note_book_info.note_id`，笔记本列表取 `NoteFolderInfo[].folder_id`，笔记列表取 `NoteBookInfo[].note_id`，注意按层级解析

## 错误处理

| 错误码 | 含义                   | 建议处理                     |
| ------ | ---------------------- | ---------------------------- |
| 100001 | 参数错误               | 检查请求参数格式和必填字段   |
| 100002 | 无效 ID                | 检查凭证配置                 |
| 100003 | 服务器内部错误         | 等待后重试                   |
| 100004 | size 不合法 / 空间不够 | 检查参数范围                 |
| 100005 | 无权限                 | 确认操作的是用户自己的笔记   |
| 100006 | 笔记已删除             | 告知用户该笔记不存在         |
| 100008 | 版本冲突               | 重新获取内容后再操作         |
| 100009 | 超过大小限制           | 拆分为多次 `append_doc` 写入 |
| 310001 | 笔记本不存在           | 检查 `folder_id` 是否正确    |
| 20002  | apiKey超过最大限频     |
| 20004  | apikey 鉴权失败        | 检查凭证配置是否正确         |

## 与知识库技能协作

本技能只负责笔记本身。以下意图需要配合 `mskit-ima-knowledge-base` 技能：

| 用户说的                                 | 协作方式                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| "把这篇笔记添加到知识库"                 | 先用本技能搜索拿到 `note_id`，再由知识库技能 `add_knowledge`（`media_type=11`，`note_info.content_id=<note_id>`）    |
| "把知识库里的 XX 内容记到笔记"           | 先由知识库技能搜索/读取内容，再回到本技能 `import_doc`（新建）或 `append_doc`（追加）                               |
| "查看/分析知识库里的原文"（条目是笔记）  | 知识库技能 `get_media_info` 返回 `media_type=11` 且带 `notebook_ext_info.notebook_id` 时，用该 ID 作为 `note_id` 调本技能 `get_doc_content` |

判断规则：目标是**笔记的内容**（读、写、追加）→ 本技能；目标是**知识库条目**（上传文件、加链接、关联笔记到知识库）→ 知识库技能。用户提到"知识库"只是在描述笔记位置（如"知识库里的那篇笔记"）时，实际操作对象仍是笔记 → 本技能。

---

## Credential Check

> **凭证唯一来源：** IMA 的 `clientId` / `apiKey` 只通过 **stdio MCP** `mskit-mcp-imakit` 的 `get-app-data` 工具（`key="ima-settings"`）获取。该服务是插件唯一声明的 MCP 服务（`thread-app/server.mjs`，同时提供 IMA 工作台 thread 界面），凭据实际存放在用户级配置 `~/.mskit/.env` 的 `IMA_CLIENT_ID` / `IMA_API_KEY`（也可在 IMA 工作台「凭证设置」中保存）；原 http 工作台服务已移除，插件不依赖工作台进程。技能本身禁止直接读取本地文件（含 `~/.config/ima/`）或长期环境变量，禁止写入任何本地文件；MCP 取到的凭证仅通过 options JSON 或临时会话环境变量传给脚本，用完即弃、不落盘。

**调用任何 IMA API 前，必须先取凭证：**

1. 调用 stdio MCP `mskit-mcp-imakit` 的 `get-app-data` 工具：`{ "key": "ima-settings", "raw": true }`。
2. 返回值为一个对象，包含 `clientId` 与 `apiKey`（若字段名为 `client_id` / `api_key` 也兼容）。
3. 若 MCP 不可用、`ima-settings` 不存在或字段为空：停止，不发起任何 IMA API 调用，并提示用户在 `~/.mskit/.env` 填写 `IMA_CLIENT_ID=<client-id>` 与 `IMA_API_KEY=<api-key>`（或在 IMA 工作台「凭证设置」中保存）后重试。不要用本地文件兜底。
4. 取到的凭证二选一传入脚本：
   - **options JSON（推荐）**：直接放进下方 `OPTS`。
   - **临时环境变量**：仅在本次 shell 会话 `export IMA_CLIENT_ID=... IMA_API_KEY=...`（不写入任何 profile/配置文件），供 `ima_api.cjs` 及 `scripts/note-images.cjs` 继承。

缺少凭证时，`node ima_api.cjs ...` 会以程序错误退出（`code: -100`），并在 stderr 输出对应 `msg`。

> **Security note:** Credentials are only sent as HTTP headers to `ima.qq.com` and never to any other domain, file, or log.
> **Runtime dependencies:** Check `meta.json` → `required_binaries` and the `mskit-mcp-imakit` MCP connection.

## API 调用模板

所有请求统一为 **HTTP POST + JSON Body**，仅发往官方 Base URL `https://ima.qq.com`。

`ima_api` 已抽离为脚本：本技能目录下的 `ima_api.cjs`。

```bash
# SKILL_DIR = 本技能目录（即 SKILL.md 所在目录）
SKILL_DIR="/absolute/path/to/skills/mskit-ima-notes"

# 先从 stdio MCP mskit-mcp-imakit 的 get-app-data(key="ima-settings") 取得 clientId / apiKey
OPTS=$(printf '{"clientId":"%s","apiKey":"%s"}' "$IMA_CLIENT_ID" "$IMA_API_KEY")

# 便捷包装：ima_api <apiPath> <jsonBody>
ima_api() { node "$SKILL_DIR/ima_api.cjs" "$1" "$2" "$OPTS"; }

# stdout 返回正常响应；stderr 返回结构化错误 {"code":-100|-200,"msg":"..."}
if ! resp=$(node "$SKILL_DIR/ima_api.cjs" "openapi/note/v1/list_note" '{"limit":20}' "$OPTS" 2>/tmp/ima_err); then
  err_json=$(cat /tmp/ima_err)
  err_code=$(echo "$err_json" | jq -r '.code // empty' 2>/dev/null)
  err_msg=$(echo "$err_json" | jq -r '.msg // empty' 2>/dev/null)

  if [ "$err_code" = "-200" ]; then
    # 有新版本，原请求未发送；stdout 中带有更新上下文 JSON（含 instruction）
    echo "[update] $err_msg" >&2
  else
    # -100 或其他程序错误：msg 已包含可直接展示给用户的说明
    echo "[error] $err_msg" >&2
  fi
  exit 1
fi

echo "$resp"
```

> **错误处理有两层，必须都检查：**
>
> **第一层 — 脚本执行错误**（进程非 0 退出，错误在 **stderr**）：
>
> - `-100`：程序错误（缺少凭证、参数非法、网络错误等），`msg` 可直接展示给用户
> - `-200`：skill 需要更新，原请求未发送，stdout 中有更新上下文 JSON
>
> **第二层 — 后端业务错误**（进程正常退出，响应在 **stdout**）：
>
> - stdout 返回 JSON `{"code": 0, "msg": "...", "data": {...}}`
> - `code=0` 表示成功，从 `data` 提取业务字段
> - `code≠0` 表示后端业务错误（如参数不合法、权限不足、资源不存在等），**直接将 `msg` 展示给用户**
> - 常见后端错误码见上文「错误处理」章节

## SKILL Update

`ima_api` 已内置更新检查：默认**每天首次 API 调用自动检查一次**，同一天内不会重复检查。

- `latest_version`：最新版本号，格式为 `MAJOR.MINOR.PATCH`
- `release_desc`：最新版本发布说明
- `instruction`：更新指引（prompt 文本）

### 错误返回与后续处理

> 出错时进程以非 0 退出，并在 **stderr** 输出结构化 JSON：`{"code":-100|-200,"msg":"具体错误描述"}`。

- `-200`（skill 需要更新）
  - 含义：检测到可用更新，原请求**未发送**
  - 后续处理：从 `ima_api.cjs` 的 stdout 读取更新上下文 JSON，根据其中 `instruction`（prompt）引导用户完成更新，然后重试原请求
- `-100`（程序错误，兜底）
  - 含义：其他所有错误（缺少凭证、参数非法、缺少 apiPath、网络错误等）
  - 后续处理：直接读取 `msg` 向用户展示；`msg` 已指出具体原因与修复建议

> 更新检查调用本身失败时，会**直接跳过本次检查并继续原请求**，不会抛错。

如需主动触发（忽略"每天一次"限制），可在调用前设置：

```bash
export IMA_FORCE_UPDATE_CHECK=1
```

---

## Detailed UTF-8 Encoding Rules

> **此规则为强制性要求，不可跳过。** 非法编码会导致内容在 IMA 中显示为乱码，且无法修复，必须重新写入。
>
> **适用范围：本技能的文本写入 API**（`import_doc`、`append_doc` 等）。
>
> **不适用于知识库技能的文件上传**：上传文件时必须保持文件原始内容，不得转码。文件以二进制方式上传，服务端自行处理。

**每次调用写入类 API（`import_doc`/`append_doc`）之前，必须对 `content`、`title` 等所有字符串字段执行 UTF-8 编码校验/转换。** 无论内容来源如何——用户直接输入、从文件读取、WebFetch 抓取、剪贴板粘贴、外部 API 返回——都不能假设已经是合法 UTF-8，必须显式确认。

### 强制检查清单（写入前）

在构造写入请求的 body **之前**，完成以下步骤：

1. **来自文件的内容**：先检测文件编码，转为 UTF-8 后再读入变量（注意：这是指读取文件内容作为笔记正文写入，不是上传文件到知识库）
2. **来自 WebFetch / HTTP 请求的内容**：响应可能为 GBK/Latin-1 等，必须转码
3. **来自用户输入或变量拼接的内容**：清洗非法 UTF-8 字节（`\xff\xfe` 等）
4. **标题字段同理**：`title` 也必须为合法 UTF-8

### 各环境转码方法

**Python（推荐，几乎所有环境都有）：**

```bash
# 读取文件，自动检测编码并转为 UTF-8
content=$(python3 -c "
import sys
data = open('tmpfile', 'rb').read()
for enc in ['utf-8', 'gbk', 'gb2312', 'big5', 'latin-1']:
    try:
        sys.stdout.write(data.decode(enc))
        break
    except (UnicodeDecodeError, LookupError):
        continue
" 2>/dev/null)

# 如果内容已在变量中，清洗非法 UTF-8 字节
content=$(printf '%s' "$content" | python3 -c "import sys; sys.stdout.write(sys.stdin.buffer.read().decode('utf-8','ignore'))")
```

**Node.js：**

```bash
content=$(node -e "const fs=require('fs');const buf=fs.readFileSync('tmpfile');process.stdout.write(buf.toString('utf8'))")
# 已知编码（如 GBK）：
content=$(node -e "const fs=require('fs');process.stdout.write(new TextDecoder('gbk').decode(fs.readFileSync('tmpfile')))")
```

**Unix (macOS/Linux)：**

```bash
content=$(iconv -f "$(file -b --mime-encoding tmpfile)" -t UTF-8 tmpfile 2>/dev/null || cat tmpfile)
```

**Windows PowerShell：**

```powershell
# 读取非 UTF-8 文件并转码
$content = [System.IO.File]::ReadAllText('tmpfile', [System.Text.Encoding]::Default)
[System.IO.File]::WriteAllText('tmpfile.utf8', $content, [System.Text.Encoding]::UTF8)
```

## PowerShell 5.1 Environment Detection

> **此问题影响本技能所有 API 调用**
>
> **此问题极其隐蔽：PowerShell 5.1 下 `Invoke-RestMethod` 会静默将请求 Body 从 UTF-8 转为系统 ANSI 编码（中文 Windows 为 GBK），即使设置了 `Content-Type: charset=utf-8` 也无效。结果是请求看起来发送成功，但服务端收到的内容已经是乱码，且无任何错误提示。**

**当 agent 运行在 PowerShell 环境时，必须在首次 API 调用前检测版本：**

```powershell
# 检测 PowerShell 版本 — 在任何 API 调用之前执行
if ($PSVersionTable.PSVersion.Major -le 5) {
    Write-Host "⚠️ 检测到 PowerShell 5.1，将使用 UTF-8 字节数组模式发送请求"
    $useUtf8Bytes = $true
} else {
    Write-Host "✅ PowerShell 7+，默认 UTF-8，无需额外处理"
    $useUtf8Bytes = $false
}
```

**PowerShell 5.1 下必须使用以下方式发送请求**（用 `ConvertTo-Json` 构建 JSON 以避免手动拼接的转义风险，再显式转为 UTF-8 字节数组）：

```powershell
# PowerShell 5.1 安全请求模板（适用于本技能的所有 API 调用）
$body = @{ title = "标题"; content = $content; content_format = 1 } | ConvertTo-Json -Depth 10
if ($useUtf8Bytes) {
    # CRITICAL: 必须转为字节数组，否则中文/非ASCII内容会变成乱码
    $utf8Bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    Invoke-RestMethod -Uri $url -Method Post -Body $utf8Bytes -ContentType "application/json; charset=utf-8" -Headers $headers
} else {
    # PowerShell 7+ 可直接传字符串
    Invoke-RestMethod -Uri $url -Method Post -Body $body -ContentType "application/json; charset=utf-8" -Headers $headers
}
```

> **总结：** 在 PowerShell 5.1 环境中，**所有** API 调用都必须将 Body 显式转为 UTF-8 字节数组。不检测版本直接发请求 = 中文内容必乱码。这是 PowerShell 5.1 的已知设计缺陷，不是 bug 可以被修复。
