---
title: Media & Listening
description: Multi-debrid and YouTube casting via bloodstream, caching LAN HLS media proxy, pure-Blood podcast/audiobook listening, and persisted checkpoints.
keywords: [media, bloodstream, dlna, airplay, cast, youtube, hls, podcasts, audiobooks, korotkoff, history]
---

Lark unifies household video casting and audio listening inside `larkd`, controllable by voice (`lark_media` / `lark_listen`), Delta Chat, or the `/remote` **Media** tab.

## Video & YouTube casting (`bloodstream`)

- **Debrid & catalog search (`bs_search`, `bs_debrid`):** supports multiple configured debrid/Stremio sources with quality caps (`max_quality`) and cached-stream preference (`prefer_cached_only`).
- **LAN TV discovery & protocols (`bs_discovery`, `bs_cast`, `bs_airplay`, `bs_youtube`):** discovers LAN renderers and casts over **DLNA**, **AirPlay** (including interactive PIN pairing in `/remote`), **Google Cast**, and **YouTube** (with device OAuth login and home/subscriptions/history/library feeds) following configurable `protocol_priority`.
- **Caching LAN media proxy (`lark_http.media_proxy` + `bs_proxy` + `bs_remux`):**
  - Proxies upstream streams on `:8765` with HTTP range caching so TVs seek smoothly and LAN credentials never leak.
  - Negotiates TLS 1.2 upstreams (`tls12`) when CDNs do not support TLS 1.3.
  - Performs on-the-fly **MKV/MP4 → HLS VOD fMP4 remuxing** and YouTube HLS manifest shaping for strict TV players.

## Podcasts & audiobooks (pure Blood)

`lark_core.listening`, `listen_vocat`, `mp3stream`, and `m4a` handle audio without local downloads or external media daemons:

- **Unified search with collision detection:** `lark_listen` searches movies/TV, Open Library / LibriVox audiobooks, and publisher RSS podcasts together. When a query matches multiple media types (`collision=true`), Lark asks which type you meant before starting playback.
- **Three playback targets:**
  1. **`/remote` browser audio player** (direct progress checkpoints via `/remote/api/listen/progress`).
  2. **LAN TVs** (via `bloodstream` casting).
  3. **ESP-VoCat room speakers** (`listen_vocat.blood`): decodes remote MP3 streams in pure Blood via `sithtoast/korotkoff` and demuxes M4A tracks, streaming 16 kHz PCM over wire protocol v2 directly to the room station.
- **Multi-file audiobook queues:** tracks `file_index`, `file_count`, and `release_key` per work, resuming at the exact chapter and position and asking for confirmation before switching editions.

## Persisted history & finished-first pruning

Video checkpoints (`playback_checkpoints`) and listening progress (`listening_progress`) live in separate SQLite tables inside `lark.db` (`blood/crates/lark_db/src/media.blood` and `listening.blood`):

| Layer | Retention / limit | Behavior |
| --- | ---: | --- |
| SQLite DB (`MAX_PLAYBACK_CHECKPOINTS`, `MAX_LISTENING_PROGRESS`) | **2,000 rows** each | Overflow prunes **finished rows oldest-first** (`finished = 1` for listening, `position_secs <= 1.0` for video) before evicting any in-progress bookmark. |
| `/remote` UI & SSE snapshots (`MEDIA_HISTORY_DISPLAY_LIMIT`, `LISTEN_HISTORY_DISPLAY_LIMIT`) | **50 items** | Keeps SSR payloads, SSE diffs, and mobile DOM compact. |
| LLM `lark_listen` history tool (`LISTEN_HISTORY_LLM_LIMIT`) | **25 items** | Keeps prompt context tight while answering "what was I listening to?". |
| Resume lookups (`get_playback_checkpoint`, `find_listening_saved`) | **All 2,000 rows** | Resuming an older movie, episode, or audiobook still finds its saved position even outside the 50-item UI window. |
