# Current Live Audio Architecture (Cloudflare D1 Shards + Render FFmpeg Opus)

Status: **Active Live Architecture (2026-12-26)**

## 1. Current Live Audio Flow (`flowchart TD`)

```mermaid
flowchart TD
    U["Reader / Admin Clicks Play"] --> API["POST /api/tts/generate"]
    API --> Init["ensureAudioCacheTable (Auto CREATE TABLE IF NOT EXISTS)"]
    Init --> D1Check{"D1 audio_cache Hit?"}
    D1Check -- "Yes (0 Gemini Calls)" --> ReturnUrl["Return /api/tts/audio/cacheKey"]

    D1Check -- "No (Cache Miss)" --> Split["Split Text (4000 x up to 3 chunks = max 12000 chars)"]
    Split --> LenCheck{"How Many Chunks?"}

    LenCheck -- "1 Chunk (<= 4000)" --> Render1["Render Worker /compress-tts (16kbps WebM Opus)"]
    Render1 -- "Fail / No Worker" --> Gem1["Edge Gemini TTS (30s timeout)"]

    LenCheck -- "2-3 Chunks (4001 - 12000)" --> GemMulti["Staggered Parallel Gemini TTS (600ms gap + 429 retry)"]
    GemMulti --> Merge["Merge Contiguous PCM Audio"]
    Merge --> Render2["Render Worker Compress PCM -> 16kbps WebM Opus"]
    Render2 -- "Render Busy / Sleep" --> WavFallback["Fallback: Edge WAV (24kHz Mono)"]

    Render1 --> SaveD1["Save 500 KB Base64 Chunks in D1 Shard (DB_AUDIO_HI / DB_AUDIO_EN)"]
    Gem1 --> SaveD1
    Render2 --> SaveD1
    WavFallback --> SaveD1

    SaveD1 --> Quota["enforceEdgeAudioQuota (Auto FIFO Cleanup)"]
    Quota --> ReturnUrl

    Gem1 -- "429 Quota Exhausted" --> Disabled["Browser Web Speech Disabled (Player Resets Cleanly)"]
    GemMulti -- "429 Quota Exhausted" --> Disabled

    ReturnUrl --> Stream["GET /api/tts/audio/cacheKey"]
    Stream --> ReadD1["Join 500 KB Base64 Chunks from D1"]
    ReadD1 --> Play["Stream Audio (HTTP 206 Range Support)"]
```

