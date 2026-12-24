---
name: mskit-ima-knowledge-base
description: |
  IMA 知识库（Knowledge Base）技能：上传文件到知识库、添加网页/微信文章、把笔记关联到知识库、
  浏览/搜索知识库与文件夹、查看知识库条目原文。
  当用户提到知识库、资料库、知识库检索，或者说"上传文件到知识库""把这个网址/文章存到知识库"
  "知识库里有没有 XX""把这篇笔记添加到知识库""导出/查看知识库里的原文"时，使用此 skill。
  如果只是新建/读取/追加个人笔记本身，请使用 mskit-ima-notes 技能。
metadata:
  openclaw:
    emoji: 📚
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
      The file-upload flow also sends requests to COS endpoints (*.myqcloud.com) using
      short-lived, scoped temporary credentials returned by the IMA API (create_media);
      the user's Client ID / API Key are never sent to COS.
    allowed_domains:
      - ima.qq.com
      - '*.myqcloud.com'
---

# Knowledge Base (知识库)

API base path: `openapi/wiki/v1` — 完整数据结构和接口参数详见 `references/api.md`。

## ⛔ 执行前必读

1. **文件上传必过安全门：** 上传文件一律按「原始文件预检 → 重名检查 → 创建媒体 → COS 上传 → 添加知识」顺序执行，任一步失败立即停止，见 [§ 文件上传安全门](#-文件上传安全门仅适用于文件上传--add_knowledge)。
2. **凭证唯一来源：** client-id / api-key 只通过 stdio MCP `mskit-mcp-imakit` 的 `get-app-data`（`key="ima-settings"`）获取，该服务是插件唯一的 MCP 服务，值来自 `~/.mskit/.env`（可在 IMA 工作台「凭证设置」中保存或直接编辑该文件）；插件不再声明任何 http 工作台服务，技能本身禁止直接读取本地文件或长期环境变量配置，见 [§ Credential Check](#credential-check)。
3. **原始内容完整性：** 文件以原始二进制上传，不转码、不压缩、不重编码；文件类型、大小、MIME、签名与 URL 来源限制以本文件为准。
4. **文件名不改：** `title` 必须原样等于 `file_name`（含扩展名）；重名时只允许"保留副本"或"取消"，不支持覆盖。
5. **PowerShell 5.1：** 如果运行在 PowerShell，首次 API 调用前检测版本；PS 5.1 请求 Body 必须使用 UTF-8 字节数组，见 [§ PowerShell 5.1 Environment Detection](#powershell-51-environment-detection)。

## 接口决策表

| 用户意图                                      | 调用接口                                                               | 关键参数                                                                                           |
| --------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 上传文件到知识库                              | `check_repeated_names` → `create_media` → COS Upload → `add_knowledge` | `media_type`（按扩展名），`knowledge_base_id`，`file_name`，`file_size`                            |
| 上传文件到知识库的某个文件夹                  | 先定位文件夹 → 同上（`folder_id` 传入目标文件夹 ID）                   | 见「文件夹操作」章节                                                                               |
| 添加网页/微信文章到知识库                     | `import_urls`                                                          | `urls`（1-10 个），`knowledge_base_id`，`folder_id`（根目录传 `knowledge_base_id`）               |
| 添加笔记到知识库                              | `add_knowledge`                                                        | `media_type=11`，`note_info.content_id=<note_id>`，`knowledge_base_id`                             |
| 添加 URL（文件型）到知识库                    | `check_repeated_names` → 下载文件 → 走"上传文件"流程                   | URL 指向 PDF/Word/PPT 等文件时，按文件方式处理                                                     |
| 检查文件名是否重复                            | `check_repeated_names`                                                 | `params[].name`，`params[].media_type`，`knowledge_base_id`，`folder_id`                           |
| 获取知识库信息                                | `get_knowledge_base`                                                   | `ids`（1-20 个，不重复）                                                                           |
| 浏览知识库内容列表 / 浏览文件夹               | `get_knowledge_list`                                                   | `knowledge_base_id`，`cursor`，`limit`(1~50)，可选 `folder_id`                                     |
| 在知识库中搜索（含文件和文件夹）              | `search_knowledge`                                                     | `query`，`knowledge_base_id`，`cursor`                                                             |
| 按关键词查找知识库（用户知道名字但不知道 ID） | `search_knowledge_base`                                                | `query`，`cursor`，`limit`(1~20)                                                                   |
| 查看/了解自己有哪些知识库                     | `search_knowledge_base`（`query` 传空字符串）                          | `query: ""`，`cursor`，`limit`(1~20)                                                               |
| 添加内容但**未指定**目标知识库                | `get_addable_knowledge_base_list` → 展示列表让用户选择                 | `cursor`，`limit`(1~50)                                                                            |
| 查看原文、分析原文、导出原文                  | `get_media_info`                                                       | `media_id`；导出/下载时在 URL 后追加 `response-content-type` + `response-content-disposition` 参数 |

### `search_knowledge_base` vs `get_addable_knowledge_base_list`

| 场景                                             | 使用接口                                       | 原因                               |
| ------------------------------------------------ | ---------------------------------------------- | ---------------------------------- |
| 用户说了知识库名称（如"添加到产品文档库"）       | `search_knowledge_base`                        | 按名称搜索，找到 ID 后继续操作     |
| 用户想浏览/了解某个知识库                        | `search_knowledge_base` → `get_knowledge_base` | 先搜到 ID，再获取详情              |
| 用户想查看自己有哪些知识库（无具体关键词）       | `search_knowledge_base`（`query: ""`）         | 空 query 返回用户的所有知识库列表  |
| 用户要添加内容但**没说添加到哪个知识库**         | `get_addable_knowledge_base_list`              | 列出有权限添加的知识库，让用户选择 |
| 用户说"添加到知识库"但上下文中无法确定哪个知识库 | `get_addable_knowledge_base_list`              | 同上，不要猜测，让用户选择         |

**绝不要**在用户已明确指定知识库名称时调用 `get_addable_knowledge_base_list`。

---

## 写入类工作流

### ⛔ 文件上传安全门（仅适用于文件上传 → `add_knowledge`）

文件上传必须按以下顺序执行；读取、搜索和浏览操作不受此门影响：

1. **原始文件预检：** 先运行 `scripts/preflight-check.cjs`。`pass=false` 立即拒绝，不询问是否继续；不支持的视频、`file://` URL、超限文件或类型/签名不匹配的图片不得进入后续步骤。
2. **文件名与重名检查：** `title` 必须原样等于 `file_name`（含扩展名），不得改名；调用 `check_repeated_names` 后，重名时只允许用户选择保留副本（追加时间戳）或取消，不支持覆盖。
3. **媒体创建与上传：** `create_media` 成功后使用返回的临时 COS 凭证上传原始文件；上传命令非零退出立即停止，不得调用 `add_knowledge`。
4. **完成写入：** 仅在 COS 上传成功后调用 `add_knowledge`，并再次检查业务响应 `code=0`；任一步失败向用户报告 `msg` 并停止。

`preflight-check.cjs` 只负责上传前原始文件校验，不转码、不压缩、不重编码；`cos-upload.cjs` 只负责二进制上传，不能替代预检。

### 上传文件到知识库

完整流程：原始文件预检 → 重名检查 → 创建媒体 → COS 上传成功门 → 添加知识。

```bash
# ── Step 1: preflight-check.cjs（原始文件预检） ──
# 有扩展名时自动推断；无扩展名时需传 --content-type
if ! PREFLIGHT=$(node "$SKILL_DIR/scripts/preflight-check.cjs" \
  --file "/path/to/report.pdf"); then
  echo "$PREFLIGHT" >&2
  exit 1
fi
echo "$PREFLIGHT"
# pass=false → 终止，将 reason 展示给用户。NEVER ask "want to try?"

# ── Step 2: Extract fields ──
FILE_NAME=$(echo "$PREFLIGHT" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.file_name)")
FILE_EXT=$(echo "$PREFLIGHT" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.file_ext)")
FILE_SIZE=$(echo "$PREFLIGHT" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(String(d.file_size))")
MEDIA_TYPE=$(echo "$PREFLIGHT" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(String(d.media_type))")
CONTENT_TYPE=$(echo "$PREFLIGHT" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));process.stdout.write(d.content_type)")

# ── Step 3: check_repeated_names（重名检查） ──
# MANDATORY for ALL file uploads (media_type 1/3/4/5/7/9/13/14/15/20/21).
# is_repeated=true → ask user: keep both (append _YYYYMMDDHHmmss) or cancel.
CHECK_BODY=$(jq -n --arg name "$FILE_NAME" --argjson media_type "$MEDIA_TYPE" --arg kb_id "<kb_id>" \
  '{params: [{name: $name, media_type: $media_type}], knowledge_base_id: $kb_id}')
ima_api "openapi/wiki/v1/check_repeated_names" "$CHECK_BODY"
# folder_id is optional — omit for root, include for subfolder

# ── Step 4: create_media ──
CREATE_BODY=$(jq -n --arg file_name "$FILE_NAME" --argjson file_size "$FILE_SIZE" \
  --arg content_type "$CONTENT_TYPE" --arg kb_id "<kb_id>" --arg file_ext "$FILE_EXT" \
  '{file_name: $file_name, file_size: $file_size, content_type: $content_type,
    knowledge_base_id: $kb_id, file_ext: $file_ext}')
CREATE_MEDIA_RESP=$(ima_api "openapi/wiki/v1/create_media" "$CREATE_BODY")
# Extract media_id and cos_credential fields. code≠0 → terminate.
# Keep the returned cos_key and credentials only for this upload workflow.

# ── Step 5: cos-upload.cjs（非零退出即停止） ──
# ⚠️ Large files may exceed default 120s timeout — set --timeout explicitly.
node "$SKILL_DIR/scripts/cos-upload.cjs" \
  --file "/path/to/report.pdf" \
  --secret-id "<cos_credential.secret_id>" \
  --secret-key "<cos_credential.secret_key>" \
  --token "<cos_credential.token>" \
  --bucket "<cos_credential.bucket_name>" \
  --region "<cos_credential.region>" \
  --cos-key "<cos_credential.cos_key>" \
  --content-type "$CONTENT_TYPE" \
  --start-time "<cos_credential.start_time>" \
  --expired-time "<cos_credential.expired_time>" \
  --timeout 300000
# ⛔ 非零退出 → 立即停止，不得调用 add_knowledge。

# ── Step 6: add_knowledge（title = file_name） ──
# ONLY execute if Step 5 succeeded (exit code 0).
# add_knowledge will verify the file was uploaded — no separate verify step needed.
ADD_BODY=$(jq -n --argjson media_type "$MEDIA_TYPE" --arg media_id "<media_id>" \
  --arg title "$FILE_NAME" --arg kb_id "<kb_id>" --arg cos_key "<cos_credential.cos_key>" \
  --argjson file_size "$FILE_SIZE" \
  '{media_type: $media_type, media_id: $media_id, title: $title,
    knowledge_base_id: $kb_id,
    file_info: {cos_key: $cos_key, file_size: $file_size, file_name: $title}}')
ima_api "openapi/wiki/v1/add_knowledge" "$ADD_BODY"
```

#### 批量上传时的重复处理

可一次性检查所有文件名（最多 2000 个）：

```bash
# 批量重名检查
ima_api "openapi/wiki/v1/check_repeated_names" '{
  "params": [
    {"name": "report.pdf", "media_type": 1},
    {"name": "slides.pptx", "media_type": 4},
    {"name": "data.xlsx", "media_type": 5}
  ],
  "knowledge_base_id": "<kb_id>",
  "folder_id": "<folder_id>"
}'
# 根目录时省略 folder_id。
# is_repeated=true → "以下文件已存在同名：report.pdf。是否保留两者？（不支持替换）"
# 保留两者 → append _YYYYMMDDHHmmss；取消 → remove from upload list
```

### 添加网页/微信文章到知识库

```bash
# 非文件上传不执行文件重名、媒体创建和 COS 上传步骤
# import_urls 的 folder_id 必填；根目录传 knowledge_base_id
ima_api "openapi/wiki/v1/import_urls" '{
  "knowledge_base_id": "<kb_id>",
  "folder_id": "<kb_id>",
  "urls": [
    "https://example.com/article",
    "https://mp.weixin.qq.com/s/xxxxx"
  ]
}'

# 添加到指定文件夹
ima_api "openapi/wiki/v1/import_urls" '{
  "knowledge_base_id": "<kb_id>",
  "folder_id": "<folder_id>",
  "urls": ["https://example.com/article"]
}'
# 返回 results 映射：{ "<url>": { url, ret_code, media_id } }
```

### 添加笔记到知识库

```bash
ima_api "openapi/wiki/v1/add_knowledge" '{
  "media_type": 11,
  "note_info": { "content_id": "<note_id>" },
  "title": "笔记标题",
  "knowledge_base_id": "<kb_id>"
}'
```

### 添加 URL 到知识库（自动检测文件型 URL）

URL 可能指向网页或可下载文件。检测逻辑 → see `references/api.md §URL Type Detection`。

**文件型 URL 处理流程**：

```bash
# 1. 探测 URL 类型
CONTENT_TYPE=$(curl -sI -L "<url>" | grep -i "^content-type:" | tail -1 | awk '{print $2}' | tr -d '\r')

# 2. 下载到临时目录
TEMP_DIR=$(mktemp -d)
curl -sL -o "$TEMP_DIR/paper.pdf" "<url>"

# 3. preflight-check.cjs（原始文件预检）
if ! PREFLIGHT=$(node "$SKILL_DIR/scripts/preflight-check.cjs" \
  --file "$TEMP_DIR/paper.pdf" --content-type "$CONTENT_TYPE"); then
  echo "$PREFLIGHT" >&2
  exit 1
fi
# pass=false → terminate

# 4. Follow "上传文件到知识库" workflow from the重名检查 step

# 5. Clean up
rm -rf "$TEMP_DIR"
```

**文件名推断**（优先级）：Content-Disposition header → URL path → last URL segment + Content-Type extension

---

---

## 文件夹操作

知识库内容以文件夹层级组织。文件夹 ID 以接口返回的 `media_id` 为准，不要凭空构造前缀。

**核心规则**：

- `add_knowledge`、`check_repeated_names`、`get_knowledge_list` 的 `folder_id` 可选；操作根目录时省略。
- `import_urls` 的 `folder_id` 必填；操作根目录时传 `knowledge_base_id`，指定子文件夹时传该文件夹 ID。
- `get_knowledge_list` 返回的 `current_path`（`FolderInfo[]`）= 面包屑。

### 定位文件夹（用户只给了名称）

```bash
# 方法 1：搜索（推荐）
ima_api "openapi/wiki/v1/search_knowledge" '{
  "query": "文件夹名称",
  "knowledge_base_id": "<kb_id>",
  "cursor": ""
}'
# 从 info_list 找匹配文件夹，取 media_id 作为 folder_id

# 方法 2：逐级浏览
ima_api "openapi/wiki/v1/get_knowledge_list" '{
  "knowledge_base_id": "<kb_id>",
  "cursor": "",
  "limit": 50
}'
```

---

## 查询类工作流（无安全门限制）

### 获取知识库信息

```bash
ima_api "openapi/wiki/v1/get_knowledge_base" '{"ids": ["<kb_id>"]}'
```

### 浏览知识库内容

```bash
# 根目录
ima_api "openapi/wiki/v1/get_knowledge_list" '{"knowledge_base_id": "<kb_id>", "cursor": "", "limit": 20}'

# 指定文件夹
ima_api "openapi/wiki/v1/get_knowledge_list" '{"knowledge_base_id": "<kb_id>", "folder_id": "<folder_id>", "cursor": "", "limit": 20}'
# 翻页：用 next_cursor，is_end=true 时停止
```

### 搜索知识库内容 / 搜索知识库列表

```bash
ima_api "openapi/wiki/v1/search_knowledge" '{"query": "关键词", "knowledge_base_id": "<kb_id>", "cursor": ""}'

# 搜索知识库列表（按名称）
ima_api "openapi/wiki/v1/search_knowledge_base" '{"query": "关键词", "cursor": "", "limit": 20}'

# 查看所有知识库
ima_api "openapi/wiki/v1/search_knowledge_base" '{"query": "", "cursor": "", "limit": 20}'
```

### 获取可添加的知识库列表

**仅当用户未指定目标知识库时使用**。

```bash
ima_api "openapi/wiki/v1/get_addable_knowledge_base_list" '{"cursor": "", "limit": 20}'
```

### 获取媒体原文内容

```bash
RESPONSE=$(ima_api "openapi/wiki/v1/get_media_info" '{"media_id": "<media_id>"}')
```

**处理分支**：

| 条件                                                    | 处理                                                              |
| ------------------------------------------------------- | ----------------------------------------------------------------- |
| `media_type=11` 且 `notebook_ext_info.notebook_id` 存在 | 将 `notebook_id` 作为 `note_id` 调用 notes 模块 `get_doc_content` |
| `url_info.url` 非空                                     | 用 `url` + `headers`（如有）请求原文                              |
| `url_info` 为空，或请求失败，或 `code≠0`                | 提示用户「请使用ima客户端查看原文」                               |

**强制下载并指定文件名**：当需要将 `url_info.url` 返回的链接作为下载链接（而非在线预览）时，可在 URL 后追加以下查询参数：

```
response-content-type=application/octet-stream&response-content-disposition=attachment;filename="<desired_filename>"
```

示例：用户要求"导出"或"下载"某个知识库文件时，将 `get_media_info` 返回的 `url` 拼接上述参数，即可让浏览器/客户端以指定文件名下载，而非在线打开。

---

## 分页

所有列表/搜索接口使用**游标分页**：首次 `cursor: ""`，检查 `is_end`，用 `next_cursor` 翻页，`is_end=true` 停止。

## 响应处理

统一结构 `{ "code": 0, "msg": "...", "data": { ... } }`。`code=0` 成功；`code≠0` 直接展示 `msg` 给用户。

## 用户体验

- **隐藏内部 ID**：面向用户展示中**永远不要暴露** `knowledge_base_id`、`media_id`、`folder_id`。使用知识库名称、文件标题、文件夹名称。
- **精简进度**：不要逐步暴露内部操作（"正在创建媒体…正在上传 COS…"）。只报告：
  - 上传文件：`"正在上传 report.pdf…"` → `"已添加到知识库「产品文档库」✓"`
  - 添加网页：`"正在添加…"` → `"已添加到「产品文档库」✓"`
  - 失败时展示 `msg`
- **批量操作**：汇总结果，如 `"3 个文件已添加到「产品文档库」，1 个失败（data.xlsx: 文件大小超限）"`
- **格式化展示**：

  **知识库列表**（`search_knowledge_base` / `get_addable_knowledge_base_list`）：

  > 搜索知识库后，用返回的 ID 列表调用 `get_knowledge_base` 获取描述信息，一并展示。

  ```
  📚 搜索结果（共 3 个知识库）：
  1. **产品文档库** — 存放产品相关的所有文档资料
  2. **技术方案库** — 各项目技术方案汇总
  3. **竞品分析库**
  ```

  **知识库内容列表**（`get_knowledge_list`）：

  ```
  📂 知识库「产品文档库」内容：
  📁 设计文档/          (3 个文件, 1 个子文件夹)
  📁 会议纪要/          (12 个文件)
  📄 产品需求文档.pdf
  📄 技术方案.docx
  📄 数据分析.xlsx
  --- 第 1 页，还有更多内容 ---
  ```

  **搜索结果**（`search_knowledge`）：

  ```
  🔍 在知识库「产品文档库」中搜索「排期」的结果：

  1. 📄 Q1排期表.xlsx (文件夹: 项目管理/)
     > ...包含**排期**计划的详细信息...
  2. 📄 开发排期讨论.pdf (文件夹: 会议纪要/)
  3. 📁 排期模板/ (文件夹: 根目录)
  ```

  **知识库详情**（`get_knowledge_base`）：

  ```
  📚 产品文档库
  📝 描述：存放产品相关的所有文档资料
  💡 推荐问题：
     - 最新的产品需求是什么？
     - 技术方案有哪些？
  ```

## 注意事项

- `get_knowledge_base` 接受 1-20 个 ID；单个 ID 也需包装为数组
- **文件夹是知识条目的一种**：返回结果中同时包含文件和文件夹
- 文件扩展名必须正确提取，用于 `media_type` 检测和 `file_ext` 字段（无点号，如 `pdf`）
- COS 上传时 `--content-type` 应传入文件的实际 MIME 类型，非 `application/octet-stream`
- 当用户提供 URL 添加到知识库时，必须先检测是否文件型 URL → see `references/api.md §URL Type Detection`
- MediaType 枚举和文件大小限制 → see `references/api.md §MediaType` and `§文件大小限制`

## 与笔记技能协作

本技能只负责知识库条目。以下意图需要配合 `mskit-ima-notes` 技能：

| 用户说的                                | 协作方式                                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| "把这篇笔记添加到知识库"                | 先由笔记技能搜索拿到 `note_id`，再回到本技能 `add_knowledge`（`media_type=11`，`note_info.content_id=<note_id>`） |
| "把知识库里的 XX 内容记到笔记"          | 先由本技能搜索/读取内容，再由笔记技能 `import_doc`（新建）或 `append_doc`（追加）                              |
| "查看/分析知识库里的原文"（条目是笔记） | 本技能 `get_media_info` 返回 `media_type=11` 且带 `notebook_ext_info.notebook_id` 时，用该 ID 作为 `note_id` 调笔记技能 `get_doc_content` |

判断规则：目标是**知识库条目**（上传文件、加链接、关联笔记）→ 本技能；目标是**笔记的内容**（读、写、追加）→ 笔记技能。用户提到"知识库"只是在描述笔记位置（如"知识库里的那篇笔记"）时，实际操作对象仍是笔记 → 笔记技能。

> **笔记正文的写入不由本技能负责**：本技能不上传/不写入笔记内容，因此 UTF-8 文本编码规则由笔记技能维护。

---

## Credential Check

> **凭证唯一来源：** IMA 的 `clientId` / `apiKey` 只通过 **stdio MCP** `mskit-mcp-imakit` 的 `get-app-data` 工具（`key="ima-settings"`）获取。该服务是插件唯一声明的 MCP 服务（`thread-app/server.mjs`，同时提供 IMA 工作台 thread 界面），凭据实际存放在用户级配置 `~/.mskit/.env` 的 `IMA_CLIENT_ID` / `IMA_API_KEY`（也可在 IMA 工作台「凭证设置」中保存）；原 http 工作台服务已移除，插件不依赖工作台进程。技能本身禁止直接读取本地文件（含 `~/.config/ima/`）或长期环境变量，禁止写入任何本地文件；MCP 取到的凭证仅通过 options JSON 或临时会话环境变量传给脚本，用完即弃、不落盘。

**调用任何 IMA API 前，必须先取凭证：**

1. 调用 stdio MCP `mskit-mcp-imakit` 的 `get-app-data` 工具：`{ "key": "ima-settings", "raw": true }`。
2. 返回值为一个对象，包含 `clientId` 与 `apiKey`（若字段名为 `client_id` / `api_key` 也兼容）。
3. 若 MCP 不可用、`ima-settings` 不存在或字段为空：停止，不发起任何 IMA API 调用，并提示用户在 `~/.mskit/.env` 填写 `IMA_CLIENT_ID=<client-id>` 与 `IMA_API_KEY=<api-key>`（或在 IMA 工作台「凭证设置」中保存）后重试。不要用本地文件兜底。
4. 取到的凭证二选一传入脚本：
   - **options JSON（推荐）**：直接放进下方 `OPTS`。
   - **临时环境变量**：仅在本次 shell 会话 `export IMA_CLIENT_ID=... IMA_API_KEY=...`（不写入任何 profile/配置文件），供 `ima_api.cjs` 及 `scripts/*.cjs` 继承。

缺少凭证时，`node ima_api.cjs ...` 会以程序错误退出（`code: -100`），并在 stderr 输出对应 `msg`。

> **Security note:** Credentials are only sent as HTTP headers to `ima.qq.com` and never to any other domain, file, or log.
> **Runtime dependencies:** Check `meta.json` → `required_binaries` and the `mskit-mcp-imakit` MCP connection.

## API 调用模板

所有请求统一为 **HTTP POST + JSON Body**，仅发往官方 Base URL `https://ima.qq.com`。

`ima_api` 已抽离为脚本：本技能目录下的 `ima_api.cjs`。

```bash
# SKILL_DIR = 本技能目录（即 SKILL.md 所在目录）
SKILL_DIR="/absolute/path/to/skills/mskit-ima-knowledge-base"

# 先从 stdio MCP mskit-mcp-imakit 的 get-app-data(key="ima-settings") 取得 clientId / apiKey
OPTS=$(printf '{"clientId":"%s","apiKey":"%s"}' "$IMA_CLIENT_ID" "$IMA_API_KEY")

# 便捷包装：ima_api <apiPath> <jsonBody>
ima_api() { node "$SKILL_DIR/ima_api.cjs" "$1" "$2" "$OPTS"; }

# stdout 返回正常响应；stderr 返回结构化错误 {"code":-100|-200,"msg":"..."}
if ! resp=$(node "$SKILL_DIR/ima_api.cjs" "openapi/wiki/v1/search_knowledge_base" '{"query":"","cursor":"","limit":20}' "$OPTS" 2>/tmp/ima_err); then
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
> - 常见后端错误码见 `references/api.md`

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

## PowerShell 5.1 Environment Detection

> **此问题影响本技能所有 API 调用**（注意：文件上传走 `cos-upload.cjs`，天然按字节传输，不受此问题影响；但所有 `ima_api` 调用仍需遵守本规则）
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
$body = @{ knowledge_base_id = "<kb_id>"; query = "关键词"; cursor = "" } | ConvertTo-Json -Depth 10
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
