---
name: mskit-ima-workbench
description: |
  IMA 工作台（ImaKit）入口技能：判断何时打开 Qoder 会话右侧栏的 IMA 图形工作台。
  当用户说"打开 IMA 工作台""打开 IMA 面板""打开笔记面板""打开知识库面板""打开 ImaKit / imakit""打开 ImaKit 工作台"，
  或要求以图形界面查看、浏览、搜索、阅读、新建、追加笔记，浏览或搜索知识库、查看原文、添加网页链接、上传文件、
  把笔记加入知识库，或提到在面板 / 侧栏 / 界面里操作 IMA 时，调用 mskit-mcp-imakit 的 open_ima_workbench（参数 {}）打开工作台。
  仅需在后台搜索、读取、新建、追加 IMA 笔记或知识库内容且用户没有要求打开界面时，不要打开工作台，
  分别使用 mskit-ima-notes / mskit-ima-knowledge-base 技能。
---

# IMA 工作台（ImaKit）入口

IMA 工作台是挂在 Qoder 会话右侧栏的图形界面，整合了 IMA 笔记与知识库操作。唯一入口是 MCP 服务 `mskit-mcp-imakit` 的工具 `open_ima_workbench`（参数 `{}`）。

## 何时打开

满足以下任一情况时调用 `open_ima_workbench`：

- 用户明确要求打开工作台或面板：「打开 IMA 工作台」「打开 IMA 面板」「打开笔记面板」「打开知识库面板」「打开 ImaKit」「打开 ImaKit 工作台」。
- 用户希望以图形界面操作 IMA：「在面板里看看我的笔记」「打开这篇笔记」「在侧栏搜索知识库」「在界面里上传文件 / 添加链接」「把这篇笔记添加到知识库」。
- 用户要求可视化浏览或管理 IMA 内容，并提到面板、侧栏、界面、窗口、列表等交互方式。
- 用户已经在工作台内继续对话（例如消息带 `ima-workbench` 上下文，或要求总结 / 操作当前界面内容）：直接处理请求，不要重复打开。

## 何时不打开

- 用户只要求搜索、浏览、读取、总结、新建、追加笔记，或搜索、上传、添加、查看知识库内容，但没有要求图形界面：分别使用 `mskit-ima-notes`、`mskit-ima-knowledge-base` 技能完成，不打开工作台。
- 只是闲聊或普通提到 IMA、笔记、知识库。
- 插件加载、凭证已配置、会话开始等时机都不自动打开。

## 调用规则

1. 调用 `open_ima_workbench`（MCP 服务 `mskit-mcp-imakit`），参数 `{}`。
2. 每次用户请求最多调用一次；成功后简短告知用户工作台已在会话右侧栏打开，不重复调用。
3. 工具不可用或返回错误时，说明原因（如 MCP 未连接、宿主不支持面板），并建议改用对应 IMA 技能完成文本读写，或在 Qoder 插件中启用 ImaKit。
4. 打开后，页面内的点击与编辑由页面调用 app-only 工具完成；模型不要在后台重复执行同一界面操作。模型侧脚本化读写仍走 `mskit-ima-notes` / `mskit-ima-knowledge-base`。
5. 不向用户索要、展示或记录 IMA 凭证；群聊场景只展示笔记标题与摘要；回复中不暴露 `noteId`、`mediaId`、`folderId`、`kbId` 等内部 ID。
