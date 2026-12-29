<!-- README_zh.md shadows package.json. -->

<p align="center">
  <img src="app/icons/icon.png" alt="Solis" width="128">
</p>

<h1 align="center">Solis（曦 / Xi）</h1>

<p align="center">
  <strong>面向 macOS Apple Silicon 的本机优先 AI 桌面伴侣</strong>
</p>

<p align="center">
  <a href="README.md">English</a> ｜
  简体中文
</p>

<p align="center">
  <strong>macOS 13+（Apple Silicon）</strong> ｜
  <strong>Node.js ≥ 22.13</strong> ｜
  <a href="LICENSE">AGPL-3.0-or-later</a> ｜
  <a href="NOTICE">上游致谢</a>
</p>

<p align="center">
  <a href="#项目简介">简介</a> ｜
  <a href="#核心能力">核心能力</a> ｜
  <a href="#架构概览">架构</a> ｜
  <a href="#快速开始与安装">安装</a> ｜
  <a href="#本机语音mlx-qwen3-tts">本机语音</a> ｜
  <a href="#开发与发布流程">开发与发布</a> ｜
  <a href="CHANGELOG.md">更新日志</a>
</p>

## 项目简介

**Solis（曦 / Xi）** 是一款面向 **macOS Apple Silicon（`arm64`）** 的本机优先个人桌面伴侣。它在你的 Mac 本机运行，集成了可交互的 Live2D 桌面伴侣、本机语音识别（**FunASR / Whisper**）、Apple Silicon 本机 **MLX Qwen3-TTS** 语音合成、**Hindsight** 长期记忆、带双向安全护栏的**持续成长引擎**、独立隔离的**微信通道**、**抖音 / 小红书**创作者流水线、受控本机文件与桌面操作，以及统一的 **Solis Hub** 控制台。

权威人物设定 **曦 V6** 从 `core/seed/xi-v6.md` 加载并校验固定摘要；旧工作区人物文件仅作为历史资料保留，不再作为当前身份加载。来源验证、动作许可与可逆 Growth 策略在各模块持续生效。

## 核心能力

- **桌宠、Live2D 与声画同步**：支持内置形象与导入的 `.model3.json` Live2D Cubism 形象（需在 `<部署根>/runtimes/live2d/` 安装获许可的 `live2dcubismcore.min.js`），支持姿态感知触摸区、预录语音、三档流式语音情绪注入与 `voiceSync.v1` 帧时钟气泡同步；按形象 API 2 编写的形象包保持向后兼容（见 [桌宠模块文档](packages/cortico-world-desktop-pet/README.md#形象包兼容承诺)）。
- **本机语音（`solis-voice` 与 MLX Qwen3-TTS）**：通过 `services/mlx-tts` 本机 HTTP 服务（`127.0.0.1:9882`，默认音色 `n1t2`，语速 `+8%`，支持发声指导与温度/高表现力采样档位）在 Apple Silicon 上合成语音，由 `packages/solis-voice`（`speech_status`、`speech_silence`、`speech_tune`）负责口播净化与气泡时钟同步。详见 [MLX TTS 服务文档](services/mlx-tts/README.md)。
- **本机语音输入**：支持按住说话、按键切换与常开收音，在本机通过 **FunASR**（SenseVoiceSmall，约 230 MB）或 **Whisper**（small，约 360 MB）转写，录音不上传云端。
- **持续成长引擎 v2 与双向护栏**：集成夜间睡眠整理（Sleep-Compute）、语用词库积累与夜间桌面对话语言自省（`chat-language-critique`），并采用轻量**双向护栏**——向内拦截垃圾内容与提示词注入（不误杀正常科普与阅读话题），向外通过 `OutboundPrivacyGuard` 统一拦截高确定性个人隐私与凭证泄露。
- **分时段自主互联网探索**：默认休眠（`companion.autonomousExplore.enabled: false`），开启后在空闲心跳时通过 Solis 独立静音浏览器自主浏览白名单平台（抖音、B站、小红书、Discord、Bluesky）及开放互联网自由配额。支持每日配额上限扩展至 200 次、上午/下午/晚间三时段均衡分配、自动避开 `02:00–06:00` 夜间反思时段、番茄钟/免打扰/高负载防冲突守卫，以及按站点风控熔断器。
- **长期记忆与 Hindsight**：应用私有 SQLite v5 队列、来源屏障（source fences）、`memory_correct` 纠错、明确遗忘优先、启动源回读并行去重、主召回与来源事实独立预算、原文短语兜底检索，以及可撤销的自我成长（Growth）策略。详见 [Hindsight 使用说明](docs/HINDSIGHT.md)。
- **独立微信通道（Phase 1–2）**：显式私聊与群聊白名单、仅主人私聊进入主会话、群聊隔离认知且不授予本机工具、Public Self-Card 公开名片、Reply Gate 回复门控、Vision Sidecar、发送缓存、本地 SQLite 表情包库（`wechat_sticker_search`）、主动发送限频与连续两次失败保守熔断。
- **双轨创作者与故事视频流水线**：面向 `douyin-companion` 与 `xhs-coffee` 双轨的创作者工作流，包含编剧室（Writers Room）与盲听审稿（Blind Listener Critic）、剪映草稿导出、本机 FFmpeg 9:16 透明字幕口播视频渲染（词边界切分与静音对齐）、强制 AI 标识声明、绑定路径与 SHA-256 摘要的显式授权门控，以及可选的 `permissions.browser.douyinAutonomousInteract`。
- **Solis Hub 控制台与多模型接入**：集中展示模型状态与用量，提供热生效的 `world:creator` 与 `world:wechat` 轨道开关、如实的模块挂载与生图通道状态、成长提案批量管理、MLX `9882` 一键试听，并支持 DeepSeek、通义千问、Kimi、智谱 GLM、豆包、MiniMax、阶跃星辰、百度千帆、OpenRouter、OpenCode Go、OpenAI、Anthropic、Gemini、xAI 与 ChatGPT 账号登录。
- **受控本机文件、电脑操作与编程助手**：原生 `mac-control`（`mac_open`、`mac_fs_*`、`mac_system`、`mac_run_command`）提供 L1–L3 安全分级、原生目录选择器与确认门控；受 `worlds.desktop-pet.cua.authorizedBundles` 约束的桌面 CUA 键鼠操作（浏览器与钥匙串永久拦截）；可选启用受 `workRoots` 约束的 [Codex 模块](packages/cortico-world-codex/README.md) 与 [opencode 模块](packages/cortico-world-opencode/README.md)。

## 架构概览

```text
.
├── app/                                 # Electron 主进程、菜单栏、图标与打包入口
├── core/                                # Agent 运行时、Hindsight 记忆、持续成长与内置 Worlds
│   ├── growth/                          # 夜间睡眠整理、双向护栏、对话语言自省
│   ├── seed/                            # 权威人物设定（曦 V6）与摘要校验
│   └── worlds/                          # 内置 World（wechat、creator、mac-control、browser 等）
├── console/                             # React + Tailwind 构建的 Solis Hub 与高级设置界面
├── packages/
│   ├── solis-voice/                     # 语音队列、口播净化、三档情绪注入与 voiceSync.v1
│   ├── cortico-world-desktop-pet/       # 桌面悬浮伴侣、Live2D 运行时、触摸区与 CUA
│   ├── cortico-world-codex/             # 受控 Codex 编程 World
│   ├── cortico-world-opencode/          # 受控 opencode 编程 World
│   └── cortico-provider-coo/            # 模型提供方适配器
├── services/mlx-tts/                    # Apple Silicon 本机 MLX Qwen3-TTS HTTP 服务（:9882）
├── scripts/                             # 构建、校验、应用同步、签名与数据迁移脚本
└── tests/                               # Vitest 单元测试与集成测试套件
```

## 快速开始与安装

### 运行环境要求

- **macOS 13 及以上（Apple Silicon / `arm64`）**
- **Node.js ≥ 22.13** 与 **pnpm 11+**（源码开发构建）

### 从源码运行

```bash
git clone https://github.com/suyu5757-lab/solis.git
cd solis
pnpm install
pnpm run dev
```

### 安装 `Solis.app`

1. 构建或将 `Solis.app`（应用标识 `app.solis.desktop`）同步至 `/Applications/Solis.app`。
2. 图标常驻屏幕顶部菜单栏，打开设置窗口时显示在程序坞。
3. 按需授予 macOS 系统权限：
   - **麦克风**（本机语音输入）
   - **输入监控**（全局说话键）
   - **录屏与系统录音** 及 **辅助功能**（可选，仅在开启电脑操作时需要）
4. 应用数据保存在 `~/Library/Application Support/Solis` 目录（`home` 存放记忆、对话、设置与 API Key，`extensions` 存放扩展，`logs` 存放日志，`home/models` 存放本机语音识别模型）。

> [!NOTE]
> 将 `/Applications/Solis.app` 拖入废纸篓卸载时，不会删除数据目录，重装后记忆与配置完整保留。

## 本机语音（MLX Qwen3-TTS）

Solis 统一使用运行在 `127.0.0.1:9882` 的 Apple Silicon MLX Qwen3-TTS 语音服务（代码位于 `services/mlx-tts/worker.py`，参数化 LaunchAgent 模板位于 `services/mlx-tts/ai.solis.mlx-tts.plist.in`）。

- 接口：`GET /health`、`POST /speak`、`POST /cancel`、`GET /clock`
- 默认配置：音色 `n1t2`、语速 `+8%`（`1.08`）、同步协议 `voiceSync.v1`
- 完整安装与自启配置见 [services/mlx-tts/README.md](services/mlx-tts/README.md)。

## 开发与发布流程

常用校验、打包、迁移与同步命令：

```bash
# 全量类型检查（core、web console、worlds）与 Vitest 测试套件
pnpm run solis:verify

# 演练同步构建产物及全部 5 个 workspace 包到 /Applications/Solis.app
pnpm run solis:sync -- --dry-run

# 同步到 /Applications/Solis.app 并执行由内而外 macOS 签名
pnpm run solis:sync

# 构建独立 macOS 安装包
pnpm run build:installer

# 从旧版 Coopanion 数据目录演练迁移至 Solis（保留符号链接并做 SHA-256 校验）
pnpm run solis:migrate -- --dry-run
```

源码构建、测试、安全与 macOS 验收流程见：

- [开发文档](docs/DEVELOPMENT.md)
- [macOS 验收指南](docs/MACOS-VALIDATION.md)
- [Hindsight 记忆指南](docs/HINDSIGHT.md)
- [安全策略](SECURITY.md)

## 资产归属与半开源生态说明

- **人物角色形象与视觉资产（个人专有资产，保留所有权利）**：**曦（Xi）** 的全新角色形象设计、定制 Live2D 模型文件、立绘/头像美术资源及专属音色资产均属于项目作者（`suyu5757-lab`）的**个人专有资产**，**不适用** AGPL-3.0-or-later 开源许可，本仓库不包含私有 Live2D 模型分发；未经作者明确书面授权，不得复制、修改、二次分发或用于任何商业用途。
- **微信接入模块（半开源外部依赖说明）**：本仓库中 `core/worlds/wechat/` 下的微信通道编排、白名单隔离、Public Self-Card、Reply Gate 与安全护栏代码为开源实现；但该通道对接的**外部第三方微信客户端/桥接运行时并非完全开源（处于半开源/非完全开放状态）**，本仓库不内置分发该外部运行时，其使用受对应第三方许可与条款约束。

## 致谢与许可

Solis 基于 **Pal-AI-Lab** 的 **Coopanion** 与 **Cortico** 演进而来，完整的上游致谢、资产归属与第三方声明见 [NOTICE](NOTICE)，桌宠模块说明见 [packages/cortico-world-desktop-pet/README.md](packages/cortico-world-desktop-pet/README.md)。

本项目源代码采用 [GNU AGPL-3.0-or-later](LICENSE) 开源许可（上述个人专有角色形象资产与外部半开源运行时除外）。
