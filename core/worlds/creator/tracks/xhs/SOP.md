# 小红书轨道操作规程（XHS Track SOP）

## 1. 核心隔离
- 仅用于 `xhs-coffee`（2.5D 咖啡/生活图文），禁串轨或调 `creator_storyboard`。`creator_status` 回执已含规程，勿翻找 SOP。

## 2. 发布前 6 步流程
1. **素材与建单**：查 `creator_status`，调 `creator_task(action="init", track="xhs-coffee")` 定选题、标题（≤20 字）、曦视角正文、标签与 3–4 张 3:4 分镜。主图与封面（且整组至少 1 张过检帧）用 `castMode="owner_and_xi"`，可穿插 1 张纯实拍空镜/器具特写（`castMode="real_scene"`，不出现 2D 曦）。同天锁定主理人与曦各一套穿搭，动作按时间推进。
2. **逐帧拿配方**：调 `creator_prompt`（禁吊带/睡衣/露肩词）拿 promptRefId。同任务 `productSlugs`/`sceneSlug` 首次锁定沿用（换器具传 `allowGearChange=true`）；含主理人帧默认保留头肩参考；等身同框走两步法，Q 版或纯实拍走 single。**构图红线**：按景别灵活安排站桌旁、Q 版坐肩头或立于器具旁留白，确保相辅相成；禁大面积遮挡在用器具（允许轻微边缘遮挡）、禁穿模与黑线串味，冲煮与电子秤合常理。
3. **Google Flow 生图**：传 promptRefId、recipeStep（stepB 附 baseImagePath）与 taskSlug 调 `browser_flow_generate` → `browser_flow_status` → `browser_flow_save_media`。禁缩写词、`browser_open` 重开首页或去 taskId 盲捞旧图；单张被拦先跳过，待其余帧全生完再统一 `browser_close` 批量切 `browser_gemini_generate_image` 补齐（拒答传 `freshThread=true`）。
4. **后处理**：按需调 `creator_postprocess` 压字或信息卡，保留无字底图。
5. **质检与超分**：调 `creator_qa`（批量自动继承配方参考图与锁定器具白底图；单槽位最多 2 轮），全过调 `creator_task(action="sync_final")` 超分。
6. **审稿与发布**：调 `creator_prepare_review` 生成审稿单、拼图与 6–8 个高浏览话题（19:30、AI 声明关）；若返回 `albumCoherenceWarning` 须人工核验跨图连贯性。**收齐主人匹配口令后才可 `creator_publish`，严禁直发**。

## 3. 通道与风控
- 开启 CLI 后 `creator_publish` 优先 sau、`creator_engage` 优先 xhs-cli；仅提交前失败回退 MCP，提交后未知或验证码严禁回退。
