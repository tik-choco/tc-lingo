# TC Lingo

[日本語](README.md) · [English](README.en.md) · **简体中文**

TC Lingo 是一款语言学习应用，专注于主动回忆、结构化写作反馈和同一主题的反复练习。用自己的话写下回答，查看反馈，再试着回答同一个问题。

[在 TC Lingo 中试用示例](https://tik-choco.github.io/tc-lingo/)。在欢迎对话框中选择 **先看批改示例**。也可以在练习标签页中先选择 **试用示例**，再点击 **查看批改示例**。无需安装或配置模型。

TC Lingo 是 tik-choco 系列应用之一。它无需后端，使用你自己的 LLM API 密钥连接兼容 OpenAI 的端点。

## 设置

```sh
npm install
npm run dev
```

开发服务器会在 `http://localhost:5173/` 启动。如果 5173 端口已被占用，则会使用其他端口。

```sh
npm run build     # 本番ビルド(tsc -b && vite build)
npm run preview   # ビルド結果のプレビュー
```

## 使用方法

1. 在**设置**标签页中设置学习语言（例如英语）、母语（例如日语）及 LLM 连接信息（baseUrl、API 密钥和模型名称）。
2. 在**练习**标签页中，让应用推荐主题或自行输入主题。写下回答后，点击**让AI批改**。你会收到修订后的回答、修改理由和一道追加问题，可以当场再答一次。
3. 点击**把错误制成卡片**，可将用错的表达加入**卡片**标签页的间隔重复复习卡组。
4. 在**复习**标签页中，先回忆答案，再翻看卡片上的答案。
5. 每个主题最多记录三次作答（初次作答、当天修订和日后重试）。在**历史**标签页中可以比较各次作答的差异。

### 备份学习数据

重置或更换设备前，可以在**设置 → 同步与备份 → 备份文件**中将学习数据保存为 JSON 文件（卡片标签页也有入口）。只需一台设备，数据不会发送到任何地方。重置前，请将文件复制到设备以外的地方。

- 包含：卡片及复习安排、话题、练习历史、阅读文章、对话、等级预估和每日复习次数（含用于区分设备计数的随机编号）
- 不包含：设置、AI 连接和 API 密钥、ID 和私钥、保管库代码，以及与助手的聊天
- 文件未加密。
- 恢复时会保留现有数据，并与文件内容合并。相同项目保留更新时间较晚的一份，已在该设备上删除的项目不会恢复。损坏的文件会被拒绝，不做任何更改。

## LLM 连接

LLM 设置使用 `@tik-choco/mistai` v0.9.0 中的连接、任务和提供服务功能。HTTP 连接和房间连接在同一列表中管理。每项任务通过 `{providerId, model}` 选择模型。推理强度按任务保存，请求中省略 `temperature`。可以为每个房间单独启用服务，并选择要共享的 HTTP 模型。

连接信息、默认模型和文本转语音（TTS）设置保存在 tik-choco 系列应用共享的 `tc-shared-llm-config-v1` 中。应用加载时会迁移旧版预设和房间设置，并保留旧版共享字段，供尚未迁移的应用使用。任务、服务设置、最近使用的模型以及各语言的语音保存在应用内。各语言的语音按 TTS 连接和模型分别保存。

运行 `npm test` 和 `npm run build` 验证改动。构建会检查日语、英语、简体中文和繁体中文的翻译键是否一致，以及译文是否为空白。

生产构建会通过 `<meta>` 标签嵌入 CSP（`script-src`、`object-src`、`base-uri` 和 `worker-src`，见 `vite-csp.ts`）。安装 Playwright Chromium 后，可在构建完成后运行 `npm run test:csp` 检查是否有违规。添加智能体工具时，请将其输入模式登记到 `src/lib/agent-tools/schemas.ts` 的 `toolSchemas` 中。

构建后运行 `npm run test:did-sync`，可以用两个真实的浏览器确认自动同步。步骤和结果见 [docs/did-sync-check.md](docs/did-sync-check.md)（日语）。密钥交换方式及其限制见 [docs/did-sync-key-exchange.md](docs/did-sync-key-exchange.md)（日语）。

## 与 tik-choco 系列应用集成

TC Lingo 通过 `localStorage` 和共享协议与同源部署的其他应用集成。LLM 设置的结构定义、存储和模型解析由 `@tik-choco/mistai/llm-config` 处理。
