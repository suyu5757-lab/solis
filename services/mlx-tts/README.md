Owner: `packages/solis-voice/src/speaker.ts`.

# Solis Local MLX TTS Worker (Qwen3-TTS E12)

Local loopback voice service on port `9882` (default speaker `n1t2`, tempo `1.08x`), shared by desktop pet streaming speech, Douyin narrated video voiceover, and WeChat voice messages.

## HTTP Protocol

- `GET /health` — readiness, loaded model path, RSS memory, queue depth, active playback state, last error.
- `GET /capabilities` — model fingerprint and default speaker (`n1t2`).
- `GET /clock` — playback clock (`current.elapsed`, `current.duration`, `queue`, `cps`, `recent_finished`) for `voiceSync.v1` bubble sync.
- `GET /status` — current epoch, active job ID, last finished job.
- `POST /speak` — enqueue streaming audio synthesis and CoreAudio playback (supports optional `instruct` vocal direction).
- `POST /cancel` — scoped (`id`) or global cancellation barrier.
- `POST /v1/audio/speech` — OpenAI-compatible non-streaming WAV synthesis (supports optional `instruct`).

## Model Symlink & LaunchAgent Template

Model weights are never committed to this repository. Symlink the local E12 MLX model directory to `tts/mlx/model` inside the Solis application data directory.

`ai.solis.mlx-tts.plist.in` provides the parameterized macOS agent template (`__PYTHON__`, `__WORKER__`, `__WORKDIR__`, `__SUPPORT_DIR__`, `__MODEL_DIR__`, `__LOG_DIR__`, `__FFMPEG__`).

## Manual Verification

Query `GET /health` and `GET /clock` on local port `9882`, and send a short `POST /speak` payload with `{"id":"probe-1","text":"你好，我是曦。","speed":1.08,"wait":true}`.
