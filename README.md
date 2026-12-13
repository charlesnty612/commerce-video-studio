# Commerce Video Studio (带货快拍)

A beginner-friendly, scene-driven short-video e-commerce workbench MiniApp for **MiniMax Code (`>=3.1.20`)**.

## Highlights

- **Scene-First Home**: Two primary workflows (**带货视频** / **爆款复刻**), 8 vertical e-commerce scene recipes (短剧带货、带货模板、服装展示、探店视频、产品口播、UGC种草、零食百货、美妆个护), and curated viral presets.
- **3-Step Creation Flow**: Drop product photos (and optional reference video or real clips) → preview & edit plain-Chinese hooks/shots with automatic compliance checks & 4K SKU-lock hero frame (`MiniMax-H3-Image`) → generate & export vertical video with platform safe-zone overlay (Douyin / Xiaohongshu / Channels).
- **Zero Extra API Keys**: Uses MiniMax Code's built-in `matrix` connector (`MiniMax-H3-Image`, `MiniMax-Hailuo-2.3`, `MiniMax-H3-Max`, `MiniMax-H3`, `synthesize_speech`, `batch_text_to_music`, `describe_images`, `videos_understand`), Host Agent (`context.agent`), Managed MCP (`/mcp/commerce`), and local `ffmpeg`/`ffprobe`.
- **Zero Runtime Dependencies**: Pure Node.js ESM backend + vanilla ESM frontend (`node_modules`-free).

## Data & Access

- **`connector: ["matrix"]`**: Used exclusively for product image understanding, viral reference video understanding, SKU lock-frame image generation, video generation, TTS voiceover, and BGM synthesis. Credentials and quotas stay inside the MiniMax Code host.
- **`agent: ["run"]`**: Used to extract selling points, remix viral video pacing, and polish beginner-friendly Chinese scripts.
- **Local storage**: All projects, custom templates, uploaded assets, and generated videos are stored strictly inside the host-isolated `context.dataDir`.
- **Local `ffmpeg` / `ffprobe`**: Spawned with argument arrays (`shell: false`) to shrink oversized reference videos before understanding and mux/concatenate local audio and clips.

## Installation in MiniMax Code

Run `scripts/install-local.ps1` (Windows PowerShell) or copy the plugin directory (excluding `tests/` and `scripts/`) into `~/.minimax/plugins/commerce-video-studio/`, restart MiniMax Code, and ask: `"打开带货快拍"`.
