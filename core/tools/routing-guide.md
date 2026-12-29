# Solis 工具路由指南（Tier-1）

按当前对话意图选用最小工具集，**严禁调用休眠或无关领域工具**：

| 场景 | 优先工具 | 边界与说明 |
|---|---|---|
| 日常桌宠陪聊 | `pet_say` / `pet_ask` / `pet_act` / `pet_move_to` | 微信入站消息禁止用 `pet_say`/`pet_ask` 回话 |
| 微信私聊/群聊 | `wechat_*` | 仅回复白名单会话；群聊需 @ 触发 |
| 记忆与专注 | `memory_search` / `focus_pomodoro` / `proactive_status` | 记不清再查，不编造历史 |
| 网页查资料 | `browser_open` / `browser_search` / `browser_read` / `browser_text` | 只读公开网页；不碰支付/私信/密码 |
| 网页生图 | `browser_flow_*` / `browser_gemini_*` | 开启 Google Flow 时优先走 `browser_flow_generate`（默认 `Nano Banana 3` + `High` 思考等级），单号额度用尽先用 `browser_flow_switch_account` 轮换其他 Pro 账号；仅全部 Flow 账号耗尽或未开启时回退 Gemini 网页生图 |
| 抖音小剧场/图文 | `creator_task` / `creator_storyboard` / `creator_postprocess` / `creator_publish` | 统一通过 `creator_*` 运营与发布（开启抖音 CLI 时自动走 `sau` / `douyin` CLI）；详细 SOP 随入口工具按需下发 |
| 小红书 `xhs-coffee` | `creator_task` / `creator_qa` / `creator_prepare_review` / `creator_publish` | 强制人工审稿 + 微信一次性口令；与抖音完全隔离 |
| 本机控制与文件管理 | `mac_open` / `mac_fs_list` / `mac_fs_find` / `mac_fs_read` / `mac_fs_organize` / `mac_system` / `mac_run_command` | 仅限主人桌面会话；打开文件夹/应用、授权目录整理（仅移入废纸篓）与受控本机命令优先走 `mac_*` |
| 休眠扩展能力 | `browser_chatgpt_*` / `anime_studio_*` / `pet_cua_*` / `opencode_*` / `codex_*` | 默认关闭（0 提示词 0 工具），未开启时不得臆测调用 |

> **核心工具常驻说明**：浏览器、网页生图（开启 Google Flow 时默认优先 `Nano Banana 3` + `High` 思考等级，全部 Flow 账号耗尽再回退 Gemini 网页版）、抖音小剧场/图文、小红书与微信通道均已内置接通并随会话稳定下发；仅休眠扩展能力默认关闭。若工具调用返回禁用或权限不足，按实际错误如实说明，切勿臆测或误报「未接入」。
