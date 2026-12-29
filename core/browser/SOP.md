# 浏览器与网页生图操作规程（Browser SOP）

## 1. 常规浏览与探索
- `browser_open`/`browser_search` 开页，`browser_read`/`browser_text` 读页；看视频先 `browser_play` 再 `browser_watch`（默认5帧，上限10帧，含转写）。
- 仅访公开 `http(s)` 页；禁支付、私信、删除及密码/隐私字段。
- `permissions.browser.autonomousInteractSites` 白名单开自主互动时，赞/藏/关/顶层评论免弹窗（受账本、账号绑定、`pressed === false`、写配额与按站熔断约束）；`unknown` 先 `browser_read` 核实勿重发。默认静音，遇风控降只读并报主人；流抖动先 `browser_play(pause=true)`，切下条用 `ArrowDown`。
- 优质钩子/审美调 `browser_douyin_study` 入 `self-growth`（口播 `includeTranscript=true`）；气泡报结论，详录留聊天页。

## 2. Google Flow（Nano Banana 3 · High）
1. **模型与提示词**：默认 `Nano Banana 3` + `thinkingLevel="High"`（禁退 `Nano Banana Pro`）。自然正向描述并标参考图角色；**局部编辑/stepB 末尾必带 Keep Clause（锁角度/背景/光影/五官/未改区）**。
2. **单任务单项目复用**：统一 `taskSlug=<taskId>`；从 `creator_prompt` 取 `promptRefId` 传 `browser_flow_generate`（stepA → stepB + `baseImagePath`，首帧素材复用）→ `browser_flow_status`（`waitSeconds=120`）→ `browser_flow_save_media`。**禁中途 `browser_open` 重开**。
3. **错误分流**：`WAITING_QUOTA` → `browser_flow_switch_account`；政策拦截/拒存参考图 → 记暂缓并跑完余槽（禁盲捞旧图或即切 Gemini）；控件/上传异常 → 同页重试≤1次，再败暂缓。
4. **批量回退 Gemini（最多切1次）**：余槽落盘后调 `browser_close`，用 `browser_gemini_generate_image`（Gemini Neon High / Nano Banana 3；拒答 `freshThread=true`）补画 → `browser_gemini_image_status` → `browser_save_gemini_image`。禁混 `taskId`。

## 3. 抖音运营与投稿
- 优先 `creator_publish`/`creator_engage`/`creator_analytics`（CLI 走 `sau`/`douyin`，只读走 `douyin-open-cli`）；仅未开 CLI 或显式回退时用 `douyin_prepare_post`/`browser_douyin_ops`/`browser_douyin_task`。
