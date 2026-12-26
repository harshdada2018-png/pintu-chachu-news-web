# PublicSpark Hybrid Audio Architecture (Backblaze B2 + D1 Metadata + Render FFmpeg + Cloudflare CDN)

Status: **Proposed Blueprint (Not yet implemented in backend)**

## 1. End-to-End Flow (`flowchart TD`)

```mermaid
flowchart TD
    U["Reader / Admin Clicks Play"] --> API["POST /api/tts/generate"]
    API --> D1Check{"D1 audio_cache Metadata Hit?"}
    D1Check -- "Yes (0 Gemini Calls)" --> ReturnUrl["Return /api/tts/audio/cacheKey"]

    D1Check -- "No (Cache Miss)" --> Split["Split Text (4000 x up to 3 chunks)"]
    Split --> Gem["Gemini TTS + Merge PCM"]
    Gem --> Render["Render FFmpeg Worker (16kbps WebM Opus)"]

    Render --> B2Ready{"B2 Keys Configured?"}
    B2Ready -- "Yes" --> B2Up["Upload Binary .webm to Backblaze B2"]
    B2Up -- "Success" --> D1Meta["Save Tiny Metadata in D1 (storage_provider = b2, 0 KB blob)"]
    D1Meta --> QuotaB2["Enforce 9 GB Cap (Delete Oldest B2 + D1)"]

    B2Ready -- "No / Upload Error" --> D1Blob["Fallback: Save 500 KB Chunks in D1 Shards"]
    D1Blob --> QuotaD1["Enforce 330 MB Safe Cap in D1"]

    ReturnUrl --> Stream["GET /api/tts/audio/cacheKey"]
    Stream --> EdgeCache{"Cloudflare CDN Cache Hit?"}
    EdgeCache -- "Yes (0 B2 Calls)" --> Play["Stream Audio (HTTP 206 Range)"]
    EdgeCache -- "No" --> ReadMeta["Read D1 Metadata Row"]
    ReadMeta -- "provider = b2" --> FetchB2["Fetch Binary from B2 (Free Bandwidth Alliance)"]
    FetchB2 --> SaveEdge["Store in Cloudflare CDN Cache"] --> Play
    ReadMeta -- "provider = d1 (Old Clips)" --> FetchD1["Read Base64 Chunks from D1"] --> Play
```

## 2. Write & Read Sequence (`sequenceDiagram`)

```mermaid
sequenceDiagram
    participant Client as Browser / Reader
    participant Edge as Cloudflare Pages API
    participant CDN as Cloudflare Edge Cache
    participant D1 as Cloudflare D1 (Metadata)
    participant Render as Render FFmpeg Worker
    participant B2 as Backblaze B2 (10 GB Free)

    Client->>Edge: POST /api/tts/generate
    Edge->>D1: SELECT cache_key, storage_provider, b2_file_id
    alt Cache Hit
        D1-->>Edge: Metadata found
        Edge-->>Client: /api/tts/audio/cacheKey (isCached: true)
    else Cache Miss
        Edge->>Render: Merge PCM -> Compress 16kbps WebM Opus
        Render-->>Edge: Compressed binary .webm (~0.6-1.2 MB)
        Edge->>B2: b2_upload_file (binary .webm)
        B2-->>Edge: fileId, fileName, contentLength
        Edge->>D1: Save metadata only (storage_provider='b2')
        Edge->>B2: Cleanup oldest files if total > 9 GB
        Edge-->>Client: /api/tts/audio/cacheKey
    end

    Client->>Edge: GET /api/tts/audio/cacheKey
    Edge->>CDN: caches.default.match()
    alt CDN Hit
        CDN-->>Client: 200/206 Audio Stream (0 B2 Calls)
    else CDN Miss
        Edge->>D1: Read metadata
        Edge->>B2: Download binary .webm (Free Bandwidth Alliance)
        B2-->>Edge: Binary stream
        Edge->>CDN: caches.default.put()
        Edge-->>Client: 200/206 Audio Stream
    end
```

## 3. Bug-Prevention & Safety Guarantees
- **Backwards Compatible:** Existing 8 D1 clips (`storage_provider = 'd1'`) continue streaming from D1 with zero data loss.
- **B2 API Quota Protection:** Cloudflare Edge Cache (`caches.default`) ensures each audio file is fetched from B2 once and served from CDN afterwards (protects B2's 2,500 daily Class B free API limit).
- **Zero Orphan Files:** Quota cleanup and article deletion delete the B2 file version first (`b2_delete_file_version`), then the D1 metadata row.
- **Graceful Fallback:** If B2 keys are missing or B2 is unreachable, audio falls back to D1 `500 KB` chunks (`330 MB` max / `260 MB` target).

