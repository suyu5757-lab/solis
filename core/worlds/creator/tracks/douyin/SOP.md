# 抖音轨道操作规程（Douyin Track SOP — v5.1）

## 1. 角色定位与红线
- 账号定位：**《人类观察日记》**（`douyin-companion` 轨道，严格与 `xhs-coffee` 隔离）。
- 主模型只做轻量流程调度员，选题、编剧、分镜与视觉编译交由独立 Skill Sidecar 和确定性门禁，严禁手写长剧本、裸写生图提示词或绕过门禁。
- 三秒钩子与平实讲故事：开头直接抛冲突/悬念，用平和、克制、大白话讲完完整故事（起因/经过/转折/结果）；零生造“虚假对比”、零中段硬塞 AI 吐槽、零翻译腔；冷门专有名词必须用 3–5 字口语解释或在画面道具中直观呈现。
- 统一视觉风格（方向 A `graphic_pop_modern_anime`）：高质感扁平哑光矢量色块 + 利落几何硬投影 + 粗细有致的清晰黑色墨线；曦出镜帧统一锁定日常常服锚点（`xi_douyin_daily_ref.png`：米白拉链短夹克配朱红拉链头、深炭灰圆领内搭、石板青百褶短裙、深炭灰中筒袜与运动鞋）。
- 故事优先弹性分镜（v5.1）：以故事节奏与画面表现力为唯一目标，不设固定帧数配额、不硬卡每帧字数或固定停顿秒数、不强凑曦中段出镜率（安全边界：`6–40` 帧，单帧口播 `4–65` 字，中段曦出镜下限 `0%`、硬上限 `<= 55%`）。

## 2. 《人类观察日记》故事视频 v5.1 标准流水线
1. **立项与选题总编**：`creator_task` (`init`, `douyin-companion`) → `creator_storyboard` (`get_prompt`, `story_video`) → `creator_storyboard` (`curate_story_brief`) 过滤非故事源、通读全文并产出纯净 `story_brief.json`；若无合格素材则直接中止，不硬凑废片。
2. **编剧与 5 项否决门禁盲审**：`creator_storyboard` (`produce_script`) 硬依赖 `story_brief.json`，自动起稿并执行 5 项布尔一票否决盲审（含真实故事完整度、无翻译腔、无虚假对比等，最多 2 轮返修）后定稿 `script.json`。
3. **弹性分镜与资产账本**：`creator_storyboard` (`produce_storyboard`) 按场景转换、道具揭示与情绪转折自然拆帧，产出 v5.1 分镜（含 `assetLedger`、`visualBible`、`frameKind`、方向 A 视觉描述与受控音效/BGM）。高频 NPC（出场 >= 4 镜）批量生图前预生成纯白底方向 A 全身定妆卡。
4. **视觉导演编译与出图 QA**：逐帧调 `creator_prompt` 签发 `promptRefId`（含精确 HEX 色锚与显式 Reference Keep-Clauses，允许有意的简短场景内道具文字如 `"VOGUE"`），全程锁定单一出图后端，严禁半途混用。先过首帧与中段锚点帧的 `creator_qa`，再批量过检；遇连续拒画熔断立即停手，回切或次日白天续跑。
5. **真实音色配音、Whisper 对齐与 9:16 合成**：`creator_postprocess` (`render_narrated_video`, `motionMode="story_dynamic"`, `burnSubtitles=true`) 启用曦真实 MLX TTS（基准语速 `1.08`，节拍速比 `hook 1.13 / setup 1.08 / turn 1.10 / climax 1.07 / aftertaste 1.00`）+ 本地 Whisper 词级强制对齐 + Satori 9:16 抖音安全区字幕与顶部 Hook 标题贴片，并通过 `runRenderedVideoHealthCheck` 音频体检（静音间隔 `<= 0.95s`、响度与时长零截断）。按需通过 `export_jianying_draft` 导出独立剪映草稿与 `import_pack/`。
6. **审核包、治理门禁与定时发布**：触发 `MANUAL_INTERVENTION` 时严禁自解锁，必须等主人显式确认。全帧过检后调 `creator_task` (`sync_final`) → `creator_prepare_review` 生成分页 `contact_sheet.png`（每页最多 16 格，多页保留 `#1/#2` 锚点）与一页式 `review-pack.html`，通过跨帧连贯性终审后置 `READY`。校准期严守禁止自动发布，停在 `READY` 零外发；放开后按周一至周六 `20:00` / 周日 `18:00` 定时走 `sau` CLI（前置失败才回退内置浏览器）发布，并强制勾选「内容由AI生成」声明。
