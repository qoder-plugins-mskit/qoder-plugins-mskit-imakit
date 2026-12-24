# IMA 工作台（Qoder thread 类型 MCP App）

挂到 Qoder 会话右侧栏的 IMA 图形界面，覆盖本插件的两类能力：**笔记**（浏览、搜索、阅读、新建、追加、加入知识库）与**知识库**（浏览文件夹、搜索、原文预览、添加网页、上传文件），底部输入框可直接把当前内容作为上下文发给 Qoder 会话里的 Agent。

纯 Node.js ESM 实现，无第三方依赖、无构建产物：`server.mjs` 直接由插件 `.mcp.json` 注册为 stdio MCP 服务，页面资源（`app.html` / `app.js`）从同目录读取并内联。

## 打开方式

- 在 Qoder 会话里说「打开 IMA 工作台 / IMA 面板 / 笔记面板 / 知识库面板 / ImaKit」，入口技能 `mskit-ima-workbench` 判断触发时机，Agent 调用入口工具 `open_ima_workbench`（参数 `{}`），宿主在会话侧栏渲染 `ui://ima-workbench/workbench.html`。
- 模型侧脚本化的 IMA 读写仍走现有技能 `mskit-ima-notes` / `mskit-ima-knowledge-base`；工作台页面内操作由页面通过同一服务的 app-only 工具完成，不需要模型介入。

## 界面结构

三段式布局 + 底部输入框：

| 区域 | 内容 |
| --- | --- |
| 左侧栏 | 顶部模式切换「笔记 / 知识库」；笔记模式下是笔记本列表（「全部笔记」+ 各笔记本，`folderType=1` 的隐藏文件夹不显示）；知识库模式下是知识库列表（可筛选），带类型徽标与条数 |
| 中间列表 | 笔记：搜索框、标题/正文切换、排序（按更新时间 / 创建时间 / 标题 / 大小）、分页「加载更多」。知识库：面包屑路径、库内搜索、文件夹与条目列表、分页 |
| 右侧详情 | 笔记正文与操作按钮；知识库条目的原文预览或二进制提示；空态、加载、错误与重试 |
| 底部输入框 | 发给 Agent 的消息，附带当前打开的笔记 / 知识库条目的上下文标签；Enter 发送，Shift+Enter 换行 |

界面默认使用深色风格；宿主发送主题变更通知时可切换明暗配色。

## 功能

### 笔记

- **浏览**：按笔记本筛选、四种排序、滚动分页（`ima_list_notes`）。
- **搜索**：按标题或正文搜索（`ima_search_notes`），结果高亮标题或片段，分页由 `start/end` 推进。
- **阅读**：打开笔记读取完整 Markdown 正文（`ima_get_note`）。
- **新建**：弹窗填写标题、正文、所属笔记本（`ima_create_note`），创建后自动打开。
- **追加**：在详情里展开追加框，提交前弹出确认对话框（追加不可撤销），确认后 `ima_append_note` 并在末尾追加。
- **复制**：复制当前笔记 Markdown 全文到剪贴板（优先 Clipboard API，宿主沙箱 iframe 无剪贴板权限时自动回退到隐藏 textarea 选区复制）。
- **加入知识库**：弹窗只列出可添加的知识库（`ima_add_note_to_kb`），成功后刷新当前知识库视图。
- **让 Agent 总结**：把笔记作为上下文发给会话，消息文本只含标题与笔记本名，`noteId` 放在结构化上下文里。点击后立即提示「正在发送到会话…」，`ui/update-model-context` 超时 8 秒、`ui/message` 超时 6 秒；失败时把完整消息留在底部输入框并聚焦，同时提示原因（连接失效会提示重新打开工作台后重试）。

### 知识库

- **知识库列表**：类型徽标「个人 / 共享 / 订阅」；显示内容条数、成员数（>1 时）、只读标记。订阅库或无权添加的库禁用「添加链接 / 上传文件」。
- **浏览**：进入知识库根目录，点击文件夹下钻，面包屑可逐级返回；内容按 `ima_list_knowledge` 分页加载。
- **库内搜索**：输入关键字搜索当前知识库（`ima_search_knowledge`），结果带高亮片段；面包屑显示当前处于搜索结果。
- **原文预览**（`ima_read_media`）：
  - 笔记类型条目直接读取笔记正文（`ima_get_media` → `ima_get_note`）。
  - 文本类链接条目（网页、Markdown 等）抓取原文纯文本预览（最多 384 KB / 8 万字符），超出部分截断提示。
  - 二进制类（PDF、图片、Office 等）显示类型与大小提示，不渲染文件内容。
  - 订阅知识库的条目会遇到 IMA 接口码 `220030`（无权限通过 skill 获取订阅知识库文件），详情区展示该提示与「重新读取」按钮。
- **添加网页**（`ima_add_urls`）：弹窗粘贴多行链接（1–10 条，仅 http/https），视频站点（bilibili / b23.tv / youtube / youtu.be）在界面与工具层均拒绝并提示到 ima 桌面客户端添加；部分失败时提示成功/失败条数。
- **上传文件**（`ima_upload_chunk` → `ima_upload_commit`）：见下文「上传安全校验」。
- **问 Agent**：把当前知识库条目作为上下文发给会话。

### 底部输入框与上下文

- 发送时先调用 `ui/update-model-context` 写入结构化上下文：

  ```json
  {
    "plugin": "ima-workbench",
    "context": { "type": "note", "noteId": "…", "title": "…", "folderId": "…", "folderName": "…" }
  }
  ```

  知识库条目对应 `type: "kbItem"`（含 `kbId`、`mediaId`、`title`、`mediaType`、`folderId`）；浏览知识库时没有打开条目则带 `type: "kb"`。
- 再调用 `ui/message` 把用户消息送入会话：有上下文时文本为 `【上下文】…\n【我的要求】…`，可见文本只显示标题、笔记本名、知识库名等，**不出现内部 ID**（`noteId` / `mediaId` / `folderId` / `kbId` 只走结构化上下文）。
- 不因宿主启动时未声明 `message` 能力或能力标记滞后而跳过发送：始终尝试 `ui/message` 并等待回执；失败时改为把完整文本留在输入框并提示原因。

## 凭证解析与安全

凭证只来自 `~/.mskit/.env`（与已安装插件 `mskit-qoderima` 一致），解析顺序：

1. 进程环境变量 `IMA_CLIENT_ID` / `IMA_API_KEY`（优先，显示「环境变量」）
2. 用户级配置文件 `~/.mskit/.env`（显示「~/.mskit/.env」；`MSKIT_ENV_FILE` / `IMA_ENV_FILE` 可覆盖路径；兼容别名键 `IMA_OPENAPI_CLIENTID` / `IMA_CLIENTID` / `CLIENT_ID` 与 `IMA_OPENAPI_APIKEY` / `IMA_APIKEY` / `IMA_APK_KEY` / `APK_KEY` / `API_KEY`）

- 客户端 ID 与 API Key 独立解析，可分别来自环境变量与文件；空值与 `${...}` 占位符视为未配置。
- 解析结果缓存 5 分钟；鉴权失败（`200002` / `20004`）立即清空缓存，修改文件或保存凭证后下一次调用即生效，无需重启服务。
- 工作台「凭证设置」对话框（未配置横幅或鉴权失败提示进入；已配置后也可直接编辑 `~/.mskit/.env`）通过 `ima_save_credentials` 把 Client ID / API Key 写回 `~/.mskit/.env` 的 `IMA_CLIENT_ID` / `IMA_API_KEY`：保留 `ARK_API_KEY` 等其它配置行、注释与换行风格，替换历史别名行，留空字段保持不变；新建文件时自动创建 `~/.mskit` 目录。输入拒绝控制字符、占位符与超过 512 字符的值。
- 对话框只显示脱敏摘要（来源、`envFile` 路径、前 4 后 4 的掩码）；若进程环境变量覆盖了文件，会提示当前生效的是环境变量。

约束：

- 不读取 `~/.config/ima/`；不调用 `check_skill_update`；凭证只写入 `~/.mskit/.env`（由用户主动在「凭证设置」保存）。原 HTTP 工作台服务与 AppData 来源已移除。
- 凭证只作为请求头发往官方 `https://ima.qq.com`；上传时的临时 COS 凭证只发往 IMA 返回的 COS 上传地址。
- 错误信息、工具返回值（除模型可见的 `get-app-data`）、日志与页面文案均不包含凭证明文；页面不显示内部 ID。
- 鉴权失败提示在「凭证设置」或 `~/.mskit/.env` 中更新 `IMA_CLIENT_ID` / `IMA_API_KEY` 后重试；未配置时首屏横幅给出说明与「凭证设置 / 重试」按钮。

## 上传安全校验

页面把文件按 512 KB 分块（base64）发送到 `ima_upload_chunk`，分块在内存中拼接（单文件 ≤ 50 MB，活动任务总量 ≤ 100 MB，20 分钟过期）；完整后 `ima_upload_commit` 依次执行：

1. **预检**（`upload.mjs`，与服务端预检脚本 `preflight-check.cjs` 规则一致）：
   - 支持类型：pdf(1) / doc,docx(3) / ppt,pptx(4) / xls,xlsx,csv(5) / md,markdown(7) / png,jpg,jpeg,webp(9) / txt(13) / xmind(14) / mp3,m4a,wav,aac(15) / html(20) / epub(21)，也识别 Content-Type 别名。
   - 大小上限：Excel/Markdown/TXT/XMind/HTML 10 MB，图片 30 MB，EPUB 50 MB，其余按 IMA 默认；工作台自身另限 ≤ 50 MB。
   - 拒绝视频文件与 mhtml/xhtml；图片按文件签名校验（仅 PNG/JPEG/WebP，且与扩展名/Content-Type 一致）。
2. **同名检查**（`check_repeated_names`，音频类型跳过）：
   - 不存在同名：直接 `create_media` → COS PUT 上传（HMAC-SHA1 签名）→ `add_knowledge` 入库。
   - 存在同名：返回 `needsConfirm`，弹窗「存在同名文件」→「保留两者」：在扩展名前追加 `_YYYYMMDDHHmmss` 重命名后重试提交；取消则调用 `ima_upload_abort` 中止。
3. 任何一步失败都会清理上传会话并提示原因。

## 协议与工具

- 服务名 `mskit-mcp-imakit`，协议 `2026-01-26`，资源 `ui://ima-workbench/workbench.html`（`text/html;profile=mcp-app`），`qoder/ui` 声明 `fullscreen` 显示模式。配置在 `.mcp.json` 中为唯一 MCP 服务（stdio，`${QODER_NODE_RUNTIME}` 启动）。
- 共 20 个工具：
  - 入口工具 `open_ima_workbench`：`visibility: ["app", "model"]`，`qoder/ui.entrypoints: [{type: "thread"}]`。
  - 模型可见的凭证工具（不挂 UI 资源，`visibility: ["model"]`）：`get-app-data`（只支持 `key="ima-settings"`，返回 `{clientId, apiKey}`，供 `mskit-ima-notes` / `mskit-ima-knowledge-base` 技能读取 `~/.mskit/.env` 凭证）、`ima_credentials_status`（只读返回 `envFile`、来源键名与 8 位 SHA-256 指纹，不含明文）。
  - 其余 17 个工具均为 `visibility: ["app"]`，仅页面可调：
    `ima_workbench_state`、`ima_save_credentials`、`ima_list_notes`、`ima_search_notes`、`ima_get_note`、`ima_create_note`、`ima_append_note`、`ima_list_knowledge_bases`、`ima_list_knowledge`、`ima_search_knowledge`、`ima_get_media`、`ima_read_media`、`ima_add_urls`、`ima_add_note_to_kb`、`ima_upload_chunk`、`ima_upload_commit`、`ima_upload_abort`。
- `initialize` 时检查 `io.modelcontextprotocol/ui` 扩展：宿主声明的 `mimeTypes` 不含本资源 MIME 时，`tools/list` 只保留 `model` 可见的工具（`open_ima_workbench`、`get-app-data`、`ima_credentials_status`）；宿主未声明扩展时视为支持 UI（与 SeedreamKit 一致，返回完整列表）。
- `ui/update-model-context` 内容带 `qoder/title: "IMA 上下文"` 与 `qoder/group: {title: "IMA 工作台"}`；`ui/message` 带 `qoder/message: {target: "active", send: true}`。
- 收到 `ui/resource-teardown` 时清理页面状态并回复空结果；`ui/notifications/host-context-changed` 更新主题。
- 业务错误以 `isError: true` 返回文本，同时带 `structuredContent: {ok: false, error, code}`；IMA 返回码 `220030` 会原样透出以便页面识别订阅库。

## 文件说明

| 文件 | 职责 |
| --- | --- |
| `server.mjs` | MCP stdio 服务：协议握手、工具定义与实现（含 `get-app-data` / `ima_credentials_status` / `ima_save_credentials`）、资源内联、分块上传会话、错误映射 |
| `ima.mjs` | IMA OpenAPI 客户端：`~/.mskit/.env` 凭证解析/保存与缓存、`api()` 调用、COS 上传签名、原文抓取 |
| `upload.mjs` | 上传预检（类型、大小、图片签名）与同名时间戳重命名、类型标签 |
| `app.html` | 界面结构与样式（深色/浅色主题），含凭证设置对话框 |
| `app.js` | 页面逻辑：postMessage 桥、状态与渲染、凭证设置与脱敏展示、对话框、上传分块循环、上下文发送 |
| `preview-mock.js` | 独立预览用 mock 宿主（仅 `preview.html` 内联，不随插件运行） |
| `build-preview.mjs` | 生成独立预览页 `preview.html` |
| `preview.html` | 独立演示页（内联 mock 宿主 + app.js），双击即可在浏览器查看与操作 |
| `test.mjs` | `node:test` 测试（预检、`~/.mskit/.env` 凭证读写与分类、协议、各工具、上传全流程、COS 签名） |

## 测试与独立预览

```bash
# 全部测试（32 项）
node --test thread-app/test.mjs

# 重建独立预览页后，用浏览器打开 thread-app/preview.html
node thread-app/build-preview.mjs
```

- 预览页填充演示数据（3 个笔记本、6 篇笔记、个人/共享/订阅 3 个知识库），右上角显示最近发给宿主的消息与上下文记录；默认预览深色配色，地址后加 `?theme=light` 可预览浅色配色。
- 预览页只用于本地查看界面与交互，不参与 Qoder 插件运行，也不被 `server.mjs` 引用。修改 `app.html` / `app.js` / `preview-mock.js` 后需重新执行 `node thread-app/build-preview.mjs`。
