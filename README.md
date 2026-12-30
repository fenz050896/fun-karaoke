# Fun Karaoke

On-demand karaoke from YouTube with AI stem separation and synced lyrics.

## Features

- YouTube search + audio download via yt-dlp
- Stem separation with Demucs and optional backing vocals via UVR MDX-Net Karaoke 2
- Synced lyrics via LRCLIB with Whisper transcription as a fallback
- Instant karaoke/full mode switching (Web Audio API)
- Play queue with drag-to-reorder and keyboard controls
- Retry failed jobs from Processing and delete saved songs from the library
- Mobile-friendly responsive layout

## Prerequisites

- **Podman** (or Docker)
- **YouTube cookies** — required for search and download (see below)

## YouTube Cookies (crucial)

YouTube blocks bot requests. You must export browser cookies:

1. Install [Get cookies.txt LOCALLY](https://chrome.google.com/webstore/detail/get-cookiestxt-locally/cclelndahbckbenkjhflpdbgdldlbecc) (Chrome) or [cookies.txt](https://addons.mozilla.org/en-US/firefox/addon/cookies-txt/) (Firefox)
2. Login to https://youtube.com in your browser
3. Click the extension → export cookies for `youtube.com`
4. Save the file as `backend/youtube-auth/youtube_cookies.txt`. Both Compose files mount this directory into the backend.

## Quick Start

Both Compose files build standalone images. Rebuild after source changes.

### Local

```bash
podman-compose up -d --build
```

### Production

```bash
podman-compose -f podman-compose.prod.yml build
podman-compose -f podman-compose.prod.yml up -d --force-recreate
curl -fsS http://127.0.0.1:8000/health
```

- Frontend: `output: 'standalone'` Next.js server
- Backend: optimized Python image
- `restart: unless-stopped`

Access at `http://localhost:3000` (or behind nginx at your domain).

## Architecture

```
Browser → Nginx → /api/* → Backend (FastAPI, port 8000)
                 → /*     → Frontend (Next.js standalone, port 3000)

Backend:
  youtube.py     — yt-dlp search + download (YouTube cookies required)
  stems.py       — Demucs stem separation (vocals, bass, drums, other)
  backing.py     — optional UVR backing vocal separation
  lyrics_sync.py — LRCLIB lookup and Whisper fallback
  main.py        — FastAPI server, job queue, audio serving

Frontend:
  audio-context.tsx  — Web Audio API player (dual AAC streams, gain toggle)
  karaoke/[videoId]/ — Karaoke playback page with synced lyrics
  components/        — MiniPlayer, search interface
```

## Ports

| Service  | Dev  | Prod |
|----------|------|------|
| Frontend | 3000 | 3000 |
| Backend  | 8000 | 8000 |

## Data

**Save to library** stores the source and processed stems in `data/downloads/` and `data/processed/`. Deleting a song removes these files, its job records and its queue entry after confirmation.

Clear **Save to library** before processing to use temporary storage. Temporary tracks appear on Home and Processing for everyone using this server. They expire after an hour without a track or audio request, or when the backend stops. Files from earlier versions marked as unsaved appear under **Previously unsaved files** for manual removal.

Select **Keep backing vocals** before processing a new song to include the estimated backing vocals in the karaoke mix. Full mode adds the lead vocal back. On first use the backend downloads the [UVR Karaoke 2 model](https://github.com/TRvlvr/model_repo/releases/tag/all_public_uvr_models) (about 50 MiB), verifies its SHA-256 digest and caches it in `data/models/`.
