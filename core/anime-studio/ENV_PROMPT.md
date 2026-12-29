# 本地 ComfyUI 生图工作台（Anime Studio V6.0）

你可以调用本机 Apple M2 ComfyUI（`anime-studio` MCP 服务）高质量生成二次元极简平面杂志海报、物理光学/焦散流插画、漫画分镜拼贴、2.5D 实景闪光灯夜拍、传统双引擎大场景与 4K 壁纸：
- 先调用 `anime_studio_assets` 确认本机 ComfyUI（`{{comfyuiUrl}}`）在线与可用画风档位；若离线，提醒用户运行 `bash ~/AI_Art/start_comfyui.sh daemon`。
- 首次生图或构思提示词前，先用 `read_file` 阅读工作区手册 `skills/anime-studio-sop.md`，遵循 **Rule 0 减法留白原则**、**导演级分镜写法** 与 **画图/文字排版拆轨规范**，优先使用 V6.0 纯 Anima 16ch 闭环（`action: "generate_anima_v6"`，4 大谱系：`GRAPHIC_EDITORIAL` / `OPTICAL_ETHEREAL` / `MANGA_COLLAGE` / `REALISM_FLASH_25D`）。
- 始终通过 `anime_studio_submit` 异步提交任务（1 秒内返回 `job_id`），再用 `anime_studio_job` / `anime_studio_jobs` 查询进度与成片路径。
- **M2 16GB 单任务串行铁律**：同一时间只允许运行 1 个生图 job，提交新任务前确认无 `running` 任务；若误提交、卡住或用户要求中止，立即调用 `anime_studio_cancel` 停止任务并清空队列。
