# mskit-qoderima

IMA OpenAPI 插件，包含三个一级技能与一个 Qoder 会话侧栏工作台：

| 能力 | 目录 | 职责 |
| --- | --- | --- |
| `mskit-ima-notes` | `skills/mskit-ima-notes/` | 笔记：搜索、浏览、读取、新建、追加、插入图片 |
| `mskit-ima-knowledge-base` | `skills/mskit-ima-knowledge-base/` | 知识库：上传文件、添加网页、关联笔记、浏览/搜索、查看原文 |
| `mskit-ima-workbench` | `skills/mskit-ima-workbench/` | IMA 工作台入口：判断何时打开 ImaKit 侧栏工作台并调用 `open_ima_workbench` |
| IMA 工作台 | `thread-app/` | Qoder `thread` 类型 MCP App：会话右侧栏的笔记与知识库图形界面，底部输入框可带上下文向 Agent 提问 |

`mskit-ima-notes` 与 `mskit-ima-knowledge-base` 各自独立自包含（`SKILL.md` + `ima_api.cjs` + `meta.json` + `references/` + `scripts/`），可单独分发；`mskit-ima-workbench` 只包含入口技能说明。

## IMA 工作台

在会话里说「打开 IMA 工作台 / IMA 面板 / 笔记面板 / 知识库面板 / ImaKit」即可在侧栏打开（入口技能 `mskit-ima-workbench` 判断触发时机，Agent 调用入口工具 `open_ima_workbench`）。仅需后台文本读写且未要求图形界面时，不会打开工作台，仍由笔记 / 知识库技能完成。

- **笔记**：按笔记本浏览、排序、按标题/正文搜索并高亮、阅读正文、新建、确认后追加、复制（剪贴板受限时回退选区复制）、加入知识库、「让 Agent 总结」（连接异常时把内容留在输入框并提示原因）。
- **知识库**：个人/共享/订阅徽标与筛选、文件夹逐级浏览与面包屑、库内搜索、原文预览（订阅库无权限时透出 `220030` 提示）、添加网页链接（1–10 条，拒绝视频站点）、上传文件（分块传输、预检类型/大小/图片签名、同名文件「保留两者」自动追加时间戳）、把当前条目发给 Agent。
- **上下文**：底部输入框把当前笔记或知识库条目通过 `ui/update-model-context` 以结构化形式挂给会话，可见文本只显示标题、不暴露内部 ID。
- **安全**：凭证从不读取 `~/.config/ima/`，不经页面或日志输出，只发往 `https://ima.qq.com`；未配置时可在工作台提示条进入「凭证设置」，把 Client ID / API Key 写回 `~/.mskit/.env`。

详见 [`thread-app/README.md`](thread-app/README.md)。

## 凭证

IMA Client ID / API Key 只从 `~/.mskit/.env` 读写（与已安装插件 `mskit-qoderima` 一致）：进程环境变量 `IMA_CLIENT_ID` / `IMA_API_KEY` 优先，其次读取 `~/.mskit/.env`（支持 `IMA_CLIENT_ID` / `IMA_OPENAPI_CLIENTID` / `IMA_CLIENTID` / `CLIENT_ID` 与 `IMA_API_KEY` / `IMA_OPENAPI_APIKEY` / `IMA_APIKEY` / `IMA_APK_KEY` / `APK_KEY` / `API_KEY` 等别名键，`${...}` 占位符视为未配置，`MSKIT_ENV_FILE` / `IMA_ENV_FILE` 可覆盖文件路径）。工作台「凭证设置」把凭证写回同一文件，保留 `ARK_API_KEY` 等其它配置行。插件不依赖任何 HTTP 工作台服务或 AppData。

## MCP 服务（`.mcp.json`）

| 服务名 | 类型 | 职责 |
| --- | --- | --- |
| `mskit-mcp-imakit` | stdio | 插件唯一 MCP 服务：`thread-app/server.mjs`，由 Qoder 内置 Node 启动；提供 IMA 工作台 thread 界面、`get-app-data`（技能读取 `~/.mskit/.env` 凭证）与凭证状态/保存工具 |

## 目录结构

```
.
├── .mcp.json                       # 注册 mskit-mcp-imakit（唯一 stdio MCP 服务）
├── .claude-plugin/plugin.json      # 插件清单
├── skills/
│   ├── mskit-ima-notes/            # 笔记技能
│   ├── mskit-ima-knowledge-base/   # 知识库技能
│   └── mskit-ima-workbench/        # 工作台入口技能（何时打开 ImaKit）
├── thread-app/                     # IMA 工作台（纯 Node ESM，无依赖、无构建）
│   ├── server.mjs                  # MCP stdio 服务与协议
│   ├── ima.mjs                     # IMA OpenAPI 客户端、~/.mskit/.env 凭证读写、COS 上传
│   ├── upload.mjs                  # 上传预检与同名重命名
│   ├── app.html / app.js           # 界面与交互（含凭证设置对话框）
│   ├── preview.html                # 独立演示页（双击可看）
│   ├── preview-mock.js / build-preview.mjs
│   ├── test.mjs                    # 32 项测试
│   └── README.md
└── assets/
```

## 测试与预览

```bash
node --test thread-app/test.mjs        # 运行工作台测试
node thread-app/build-preview.mjs      # 重建独立预览页 thread-app/preview.html
```
