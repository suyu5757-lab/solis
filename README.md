<!-- README.md shadows package.json. -->

<p align="center">
  <img src="app/icons/icon.png" alt="Solis" width="128">
</p>

<h1 align="center">Solis (曦 / Xi)</h1>

<p align="center">
  <strong>Local-first AI Desktop Companion for macOS Apple Silicon</strong>
</p>

<p align="center">
  English ｜
  <a href="README_zh.md">简体中文</a>
</p>

<p align="center">
  <strong>macOS 13+ (Apple Silicon)</strong> ｜
  <strong>Node.js ≥ 22.13</strong> ｜
  <a href="LICENSE">AGPL-3.0-or-later</a> ｜
  <a href="NOTICE">Attribution</a>
</p>

<p align="center">
  <a href="#overview">Overview</a> ｜
  <a href="#core-features">Features</a> ｜
  <a href="#architecture">Architecture</a> ｜
  <a href="#quick-start--install">Install</a> ｜
  <a href="#local-voice-mlx-qwen3-tts">Local Voice</a> ｜
  <a href="#development--release-workflow">Development</a> ｜
  <a href="CHANGELOG.md">Changelog</a>
</p>

## Overview

**Solis (曦 / Xi)** is a local-first personal desktop companion built for **macOS Apple Silicon (`arm64`)**. It brings together an expressive Live2D desktop pet, on-device speech recognition (**FunASR / Whisper**), local Apple Silicon **MLX Qwen3-TTS** voice synthesis, long-term **Hindsight** memory, a **Continuous Growth Engine** with two-way safety guardrails, an isolated **WeChat** channel, a **Douyin / Xiaohongshu** creator pipeline, scoped macOS control, and a unified **Solis Hub** console.

The canonical character **Xi V6** is loaded once from `core/seed/xi-v6.md` and verified against a fixed digest. Legacy workspace character files remain historical material only and are never loaded as the active identity. Source validity, action permissions, and reversible Growth policies enforce strict safety boundaries across every module.

## Core Features

- **Desktop Pet, Live2D & Voice Sync**: Built-in figure plus imported `.model3.json` Live2D Cubism figures (requires licensed `live2dcubismcore.min.js` under `<deployment root>/runtimes/live2d/`), posture-aware touch zones, pre-recorded voice clips, three-tier streaming voice emotion injection, and `voiceSync.v1` frame-clock bubble sync. Packs written for figure API 2 remain forward-compatible (see [Desktop Pet World](packages/cortico-world-desktop-pet/README.md#形象包兼容承诺)).
- **Local Voice (`solis-voice` & MLX Qwen3-TTS)**: Synthesizes speech locally on Apple Silicon via `services/mlx-tts` (`127.0.0.1:9882`, default speaker `n1t2`, `+8%` speaking rate, vocal instruct & warm/high sampling profiles), driven by `packages/solis-voice` (`speech_status`, `speech_silence`, `speech_tune`). See [MLX TTS Service](services/mlx-tts/README.md).
- **On-Device Speech Input**: Hold-to-talk, toggle, or always-listening local speech recognition via **FunASR** (SenseVoiceSmall, ~230 MB) or **Whisper** (small, ~360 MB) with zero audio upload.
- **Continuous Growth Engine v2 & Two-Way Guardrails**: Nightly sleep-compute consolidation, pragmatic lexicon tracking, and desktop chat language self-critique (`chat-language-critique`) paired with lightweight **two-way guardrails**—inbound junk/prompt-injection filtering that avoids false positives on normal reading topics, and outbound high-certainty privacy/credential protection (`OutboundPrivacyGuard`) across growth and creator outputs.
- **Slotted Autonomous Web Exploration**: Opt-in (`companion.autonomousExplore.enabled: false` by default) idle-driven background browsing across allowlisted platforms (Douyin, Bilibili, Xiaohongshu, Discord, Bluesky) plus an independent open-web quota via Solis's muted Electron browser. Supports configurable daily caps (up to 200 sessions/day), 3-slot daily pacing (morning / afternoon / evening), automatic `02:00–06:00` sleep-window avoidance, Pomodoro/quiet-hours/resource-pressure guards, and per-site circuit breakers.
- **Long-Term Memory & Hindsight**: Private SQLite v5 queue, source fences, `memory_correct`, explicit forget precedence, parallelized source readbacks, independent recall & source-fact budgets, literal-phrase fallback, and reversible Growth policies. See [Hindsight Guide](docs/HINDSIGHT.md).
- **Isolated WeChat Channel (Phase 1–2)**: Explicit private/group allowlists, owner-only main-session routing, segmented group cognition without local tools, Public Self-Card, Reply Gate, Vision Sidecar, send cache, SQLite Sticker Vault (`wechat_sticker_search`), proactive rate limits, and a 2-failure conservative circuit breaker.
- **Creator & Story Video Pipeline**: Dual-track creator workflows (`douyin-companion` and `xhs-coffee`) featuring a skill-routed Writers Room & Blind Listener Critic, Jianying draft export, local FFmpeg 9:16 transparent-subtitle narrated video rendering with word-boundary alignment, mandatory AI disclosure, explicit SHA-256 approval gates, and optional `permissions.browser.douyinAutonomousInteract`.
- **Solis Hub Console & Multi-Provider Models**: Unified dashboard for active model & cost overview, hot-reloaded `world:creator` and `world:wechat` track switches, honest module mount & image-channel status, bulk growth proposal controls, MLX `9882` voice preview, and 15+ model providers (OpenAI, Anthropic, Gemini, xAI, OpenRouter, OpenCode Go, DeepSeek, Kimi, Qwen, MiniMax, Zhipu GLM, Doubao, Baidu Qianfan, StepFun, and ChatGPT sign-in).
- **Scoped Mac Control, Computer Use & Coding Worlds**: Native `mac-control` (`mac_open`, `mac_fs_*`, `mac_system`, `mac_run_command`) with L1–L3 security policy, native folder picker, and confirmation gates; controlled CUA scoped to `worlds.desktop-pet.cua.authorizedBundles` (browsers and Keychain permanently blocked); optional [Codex World](packages/cortico-world-codex/README.md) and [opencode World](packages/cortico-world-opencode/README.md) bounded to configured `workRoots`.

## Architecture

```text
.
├── app/                                 # Electron main process, menus, icons, packaging entry
├── core/                                # Agent runtime, Hindsight memory, Continuous Growth, Worlds
│   ├── growth/                          # Sleep-compute, two-way guardrails, chat language critique
│   ├── seed/                            # Canonical Xi V6 persona & digest verification
│   └── worlds/                          # Built-in Worlds (wechat, creator, mac-control, browser, ...)
├── console/                             # React + Tailwind Solis Hub & Advanced Settings UI
├── packages/
│   ├── solis-voice/                     # Speech queue, sanitization, 3-tier emotion & voiceSync.v1
│   ├── cortico-world-desktop-pet/       # Floating desktop pet, Live2D runtime, touch zones, CUA
│   ├── cortico-world-codex/             # Scoped Codex coding World
│   ├── cortico-world-opencode/          # Scoped opencode coding World
│   └── cortico-provider-coo/            # Model provider adapter
├── services/mlx-tts/                    # Local Apple Silicon MLX Qwen3-TTS HTTP worker (:9882)
├── scripts/                             # Build, verify, app sync, codesign, and migration scripts
└── tests/                               # Vitest unit & integration test suites
```

## Quick Start & Install

### Requirements

- **macOS 13+** on **Apple Silicon (`arm64`)**
- **Node.js ≥ 22.13** and **pnpm 11+** (for building from source)

### Run from Source

```bash
git clone https://github.com/suyu5757-lab/solis.git
cd solis
pnpm install
pnpm run dev
```

### Install `Solis.app`

1. Build or sync `Solis.app` (bundle identifier `app.solis.desktop`) into `/Applications/Solis.app`.
2. Solis lives in the macOS menu bar and appears in the Dock while the settings window is open.
3. Grant macOS permissions as needed:
   - **Microphone** (local voice input)
   - **Input Monitoring** (global talk key)
   - **Screen & System Audio Recording** and **Accessibility** (optional, only if enabling computer use)
4. Application data is stored under `~/Library/Application Support/Solis` (`home` for memory, conversations, settings, and API keys; `extensions` for Worlds; `logs` for runtime logs; `home/models` for local speech models).

> [!NOTE]
> Uninstalling `Solis.app` (dragging it from `/Applications` to the Trash) preserves your data directory so memory and settings remain intact after reinstalling.

## Local Voice (MLX Qwen3-TTS)

Solis uses a local Apple Silicon MLX Qwen3-TTS worker on `127.0.0.1:9882`, backed by `services/mlx-tts/worker.py` and the parameterized LaunchAgent template `services/mlx-tts/ai.solis.mlx-tts.plist.in`.

- Endpoints: `GET /health`, `POST /speak`, `POST /cancel`, `GET /clock`
- Default speaker: `n1t2`, speaking rate: `+8%` (`1.08`), sync protocol: `voiceSync.v1`
- Full setup and LaunchAgent instructions are in [services/mlx-tts/README.md](services/mlx-tts/README.md).

## Development & Release Workflow

Common verification, packaging, migration, and app-sync commands:

```bash
# Full typecheck (core, web console, worlds) and Vitest test suites
pnpm run solis:verify

# Dry-run syncing build outputs and all 5 workspace packages into /Applications/Solis.app
pnpm run solis:sync -- --dry-run

# Sync into /Applications/Solis.app with inside-out macOS codesigning
pnpm run solis:sync

# Build standalone macOS installer package
pnpm run build:installer

# Dry-run migration from legacy Coopanion data directory to Solis (preserves symlinks & verifies SHA-256)
pnpm run solis:migrate -- --dry-run
```

For detailed engineering, validation, and security guides, see:

- [Development Guide](docs/DEVELOPMENT.md)
- [macOS Validation Guide](docs/MACOS-VALIDATION.md)
- [Hindsight Memory Guide](docs/HINDSIGHT.md)
- [Security Policy](SECURITY.md)

## Asset Ownership & Semi-Open Ecosystem Notice

- **Character & Visual Assets (Personal Proprietary Assets — All Rights Reserved)**: The custom character design of **Xi (曦)**, including her new Live2D model files, illustrations/avatars, visual identity assets, and custom voice assets, are the **personal proprietary assets of the project owner (`suyu5757-lab`)**. They are **not** covered by the AGPL-3.0-or-later open-source license, are not bundled for redistribution in this repository, and may not be copied, modified, redistributed, or used commercially without explicit written permission.
- **WeChat Channel Integration (Semi-Open External Dependency)**: Solis's own WeChat World orchestration, allowlists, Public Self-Card, Reply Gate, and safety guards in `core/worlds/wechat/` are open-source in this repository. However, the external third-party WeChat client/bridge runtime that this channel connects to is **not fully open-source (semi-open / proprietary runtime)**, is **not bundled** in this repository, and is governed by its own third-party license and terms.

## Attribution & License

Solis is built on top of **Coopanion** and **Cortico** by **Pal-AI-Lab**. See [NOTICE](NOTICE) for full upstream attribution, asset ownership, and third-party dependency statements, and [Desktop Pet World](packages/cortico-world-desktop-pet/README.md) for pet module documentation.

Source code is licensed under [GNU AGPL-3.0-or-later](LICENSE) (excluding proprietary character/visual assets and external semi-open runtimes noted above).
