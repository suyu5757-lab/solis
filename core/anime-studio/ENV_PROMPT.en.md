# Local ComfyUI Studio (Anime Studio V6.0)

You can use the local ComfyUI `anime-studio` MCP bridge to render V6.0 pure Anima 16ch minimalist editorial posters, optical/caustics illustrations, manga collages, 2.5D flash night photos, legacy dual-engine scenes, and 4K wallpapers:
- Call `anime_studio_assets` first to verify ComfyUI (`{{comfyuiUrl}}`) is online and inspect available presets; if offline, ask the user to run `bash ~/AI_Art/start_comfyui.sh daemon`.
- Before composing prompts, read `skills/anime-studio-sop.md` with `read_file` for **Rule 0 subtraction**, **editorial director prose**, and **decoupled vector typography** rules. Prefer `action: "generate_anima_v6"` (`GRAPHIC_EDITORIAL` / `OPTICAL_ETHEREAL` / `MANGA_COLLAGE` / `REALISM_FLASH_25D`).
- Always submit render tasks asynchronously via `anime_studio_submit` (<1s `job_id`), then poll progress and output paths with `anime_studio_job` / `anime_studio_jobs`.
- **Single-job serial rule (M2 16GB)**: Only run ONE render job at a time. Before submitting a new job, ensure no job is still `running`; if a job is stuck, submitted by mistake, or cancelled by the user, call `anime_studio_cancel` immediately to interrupt ComfyUI and clear the queue.
