---
title: Media & Listening
description: Unified playback queue, cross-device handoff, bloodstream/bs_proxy HLS remuxing, local audiobook library, and deploy auto-resume.
keywords: [media, bloodstream, bs_proxy, dlna, airplay, cast, youtube, hls, podcasts, audiobooks, smear, queue, handoff, history]
---

Lark unifies household video casting, podcasts, and local/remote audiobooks behind a single playback core (`lark_core/src/playback.blood`), controllable by voice (`lark_media` / `lark_listen` + zero-LLM fast-paths), Delta Chat, on-device VoCat/KALLSUP Now Playing controls, or the `/remote` **Listen** and **Watch** tabs.

## Unified playback, Up Next queue & universal handoff

- **Shared playback model (`lark_api` + `lark_core/src/playback.blood`):** Movies/TV, YouTube, podcasts, and audiobooks all share `PlaybackItem`, `PlaybackTarget` (`Browser` | `Vocat` | `Tv`), and the persistent `playback_queue` table in `lark.db`.
- **Up Next queue:** Add, reorder, skip, or clear upcoming audio and video items from `/remote`, voice commands, or LLM tools (`/remote/api/playback/*`).
- **Universal cross-device handoff:** Transfer active playback in one tap or by voice between the `/remote` browser player, any VoCat/KALLSUP room speaker, and household LAN TVs (including TV-to-TV video handoff).
- **Zero-interruption deploy auto-resume (`deploy_resume.blood`):** On graceful `lark deploy` shutdown, `larkd` atomically snapshots the LAN proxy secret, active proxy token table, live TV playback state, and active VoCat listening sessions (`runtime-resume.json`, one-shot with TTL). After the ~1 s restart, TV Range/HLS streams keep flowing seamlessly and VoCat rooms resume playback as soon as they reconnect.

## Video & YouTube casting (`bloodstream` + `bs_proxy`)

- **Debrid & catalog search (`bs_search`, `bs_debrid`):** Supports multiple configured debrid/Stremio sources with quality caps (`max_quality`), source-tier ranking (BluRay > WEB-DL > WEBRip > HDTV > DVD), default camrip/telesync exclusion (`allow_cam: false`), and cached-stream preference (`prefer_cached_only`), all adjustable in `/remote` Settings.
- **LAN TV discovery & protocols (`bs_discovery`, `bs_cast`, `bs_airplay`, `bs_youtube`):** Discovers LAN renderers and casts over **DLNA**, **AirPlay** (including interactive PIN pairing in `/remote`), **Google Cast**, and **YouTube** (with device OAuth login and home/subscriptions/history/library feeds) following configurable `protocol_priority`.
- **Caching LAN media proxy (`bloodstream/pkg/bs_proxy` + `lark_http.media_proxy`):**
  - Generic RFC 9110 Range caching, `WaitFlag` in-flight block dedup, seek-gen prefetching, HLS manifest rewriting, local file Range serving, and on-the-fly **MKV/MP4 → HLS VOD fMP4 remuxing** live in `bloodstream/pkg/bs_proxy` behind a `ProxyFetcher` seam.
  - `lark_http/src/media_proxy.blood` (~310 LOC) adds secret-prefix auth, token eviction sync, TLS 1.2 fallback (`tls12` via `lark_media`), and `pkg/otel` tracing spans.

## Podcasts, remote audiobooks & local audiobook library (pure Blood)

`lark_core.listening`, `listen_library`, `listen_vocat`, and `lark_media` handle audio end-to-end in pure Blood (zero `ffmpeg`, zero external media servers):

- **Unified search with collision detection:** `lark_listen` searches local audiobooks, movies/TV, Open Library / LibriVox audiobooks, and publisher RSS podcasts together. When a query matches multiple media types (`collision=true`), Lark asks which type you meant before starting playback.
- **Local audiobook library & `/remote` upload:** Drag-and-drop M4B/MP3/FLAC/OGG audiobooks in the `/remote` **Listen** tab (`POST /remote/api/listen/upload`, chunked). A pure-Blood scanner extracts tags, duration, chapters, and cover art into normalized SQLite tables (`local_audiobooks`, `local_audiobook_tracks`, `local_audiobook_chapters`) and watches `~/.local/share/lark/audiobooks/` automatically via `pkg/watch`.
- **Subscriptions & bookmarks:** Subscribe to podcast RSS feeds (`podcast_subscriptions`) and save timestamped notes (`listening_bookmarks`) across chapters and episodes.
- **Three playback targets:**
  1. **`/remote` browser player:** Persistent bottom mini-player + native `<dialog>` audio player with MediaSession lock-screen controls, sleep timer, playback speed, and chapter/bookmark navigation.
  2. **LAN TVs:** Cast via `bloodstream` and `bs_proxy`.
  3. **ESP-VoCat / KALLSUP room speakers:** Pure-Blood WAV/MP4/MKV/Ogg/AAC/Opus/Vorbis/MP3/FLAC/AC-3/DTS decoding and polyphase resampling (`smear`) stream 16 kHz PCM over wire protocol v2 with voice ducking/barge-in, an on-device `lark_ui` Now Playing screen (`TerminalMode.Listening`), touch Play/Pause/`±15s`/Stop controls, and rotary crown volume/play-pause mapping.

## Persisted history & finished-first pruning

Video checkpoints (`playback_checkpoints`) and listening progress (`listening_progress`) live in separate SQLite tables inside `lark.db`:

| Layer | Retention / limit | Behavior |
| --- | ---: | --- |
| SQLite DB (`MAX_PLAYBACK_CHECKPOINTS`, `MAX_LISTENING_PROGRESS`) | **2,000 rows** each | Overflow prunes **finished rows oldest-first** (`finished = 1` for listening, `position_secs <= 1.0` for video) before evicting any in-progress bookmark. |
| `/remote` UI & SSE snapshots (`MEDIA_HISTORY_DISPLAY_LIMIT`, `LISTEN_HISTORY_DISPLAY_LIMIT`) | **50 items** | Keeps SSR payloads, SSE diffs, and mobile DOM compact. |
| LLM `lark_listen` history tool (`LISTEN_HISTORY_LLM_LIMIT`) | **25 items** | Keeps prompt context tight while answering "what was I listening to?". |
| Resume lookups (`get_playback_checkpoint`, `find_listening_saved`) | **All 2,000 rows** | Resuming an older movie, episode, or audiobook still finds its saved position even outside the 50-item UI window. |
