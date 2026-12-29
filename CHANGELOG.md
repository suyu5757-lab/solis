Owner: `package.json`

# 更新日志 / Changelog

功能更新递增次版本；仅修复问题的更新递增修订版本。Feature additions increment the minor version; fixes alone increment the patch version.

## [1.1.0] - 2026-12-10

### Added / 新增
- **持续成长引擎 v2 与双向护栏 / Continuous Growth v2 & Two-Way Guardrails**：新增向内垃圾/注入过滤与向外高确定性隐私/凭证拦截（`OutboundPrivacyGuard`），并加入夜间桌面对话语言自省（`chat-language-critique`）与语用词库演进；移除残留的本机微信 LoRA 钩子。
- **分时段自主互联网探索 / Slotted Autonomous Web Exploration**：每日探索配额上限扩展至 200 次（开放网页上限 60 次），支持上午/下午/晚间三时段均衡分配，并自动避开 `02:00–06:00` 夜间整理窗口。
- **独立微信通道 Phase 1–2 / Isolated WeChat Phase 1–2**：落地 Public Self-Card、Reply Gate、Vision Sidecar、发送缓存、情感联动与健壮 JSON 回填校验。
- **创作者故事视频与剪映流水线 / Creator Story Video & Jianying Pipeline**：新增编剧室（Writers Room）与盲听审稿（Blind Listener Critic）、剪映草稿导出、透明字幕与词边界静音对齐、抖音每日定时发布与强制 AI 标识，以及休眠态小红书 CLI 适配。
- **语音情绪与桌宠交互 / Streaming Voice Emotion & Posture-Aware Touch Zones**：支持三档流式语音情绪注入、MLX TTS 发声指导与采样档位、姿态感知触摸区与预录语音解耦。
- **原生 `mac-control` 与受控 CUA / Native `mac-control` & Scoped CUA**：新增 L1–L3 分级本机文件/命令工具、Solis Hub 原生目录选择器、CUA `authorizedBundles` 边界与启动期 SQLite/Hindsight 并行性能优化。

### Fixed / 修复
- **macOS 嵌套签名 / Nested macOS Codesigning**：`scripts/sync-app.ts` 改为由内而外签名嵌套 bridge helper，并支持按 Keychain SHA-1 指纹精确签名。
- **Solis Hub 成长治理 / Solis Hub Growth Governance**：支持成长提案一键全拒与自定义敏感词撤回，消除启动期同步 SQLite 阻塞。

---

## Upstream Coopanion History (Archived)

以下为上游 Coopanion 演进节点（历史发布说明已归档至 git 历史）：

### [1.0.0] - 2026-11-23

五领域统一长期记忆（SQLite v5 + Hindsight + Forget/Fence 跨 epoch 证据自愈）、统一成长引擎与严格 Provider 分区、E12 语音-气泡时钟同步、双站网页生图工作区、抖音全链路极速发布与同源 API 数据回读、macOS 桌面 CUA 护栏、以及原生本地 ComfyUI（Anime Studio v5.1）异步 MCP World 与 Skill 接入；全量 14/14 实机验收通过。

Unified five-domain long-term memory (SQLite v5 + Hindsight + cross-epoch Forget/Fence evidence recovery), unified experience/growth engine with strict provider isolation, E12 voice-bubble clock sync, dual-site web image workspace, Douyin creator publish & same-origin metrics pipeline, macOS desktop CUA guardrails, and native local ComfyUI (Anime Studio v5.1) async MCP World & Skill integration; all 14/14 live verification gates passed.

### [0.4.0] - 2026-10-27

OpenCode 编码助手与终端客人、Codex 执行助手、傲娇人设与主动交流、自我成长、视频多帧与本地转写、浏览器分享、情绪参考语音；后台输入保护、会话续接和安装依赖修复。

### [0.3.0] - 2026-10-26

自己的浏览器、后台窗口和五套服装。Independent browser, background window control and five outfits.

更早版本见 [Releases](https://github.com/suyu5757-lab/solis/releases)。
