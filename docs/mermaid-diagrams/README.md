# PublicSpark Architecture & Mermaid Diagrams

All project Mermaid architecture diagrams are organized and indexed here for easy viewing, reuse, and reference.

## Diagrams Index

1. **[CURRENT_LIVE_AUDIO_ARCHITECTURE.md](./CURRENT_LIVE_AUDIO_ARCHITECTURE.md)** ([HTML](./CURRENT_LIVE_AUDIO_ARCHITECTURE.html) | [PDF](./CURRENT_LIVE_AUDIO_ARCHITECTURE.pdf)) *(Active Live Audio System)*
   - Current live setup: `4,000 × 3` chunking, Render FFmpeg `16 kbps` WebM Opus compression, `ensureAudioCacheTable`, `500 KB` D1 shard chunks (`DB_AUDIO_HI` / `DB_AUDIO_EN`), and Browser TTS disabled.
2. **[AUDIO_B2_HYBRID_ARCHITECTURE.md](./AUDIO_B2_HYBRID_ARCHITECTURE.md)** *(Proposed Blueprint)*
   - Backblaze B2 (`10 GB` Free Binary Storage) + Cloudflare D1 Metadata + Render FFmpeg (`16 kbps` WebM Opus) + Cloudflare CDN Edge Cache (`flowchart TD` & `sequenceDiagram`).
2. **[AUDIO_SYSTEM_ARCHITECTURE_DIAGRAM.html](../AUDIO_SYSTEM_ARCHITECTURE_DIAGRAM.html)** *(Current Live Audio System)*
   - Current D1 Audio Shards (`DB_AUDIO_HI` / `DB_AUDIO_EN`) + Render FFmpeg compression diagrams (`flowchart TD`, `sequenceDiagram`, `flowchart LR`) — also exported as [PDF](../AUDIO_SYSTEM_ARCHITECTURE_DIAGRAM.pdf).
3. **[TRANSLATION_CACHING_ARCHITECTURE.html](../TRANSLATION_CACHING_ARCHITECTURE.html)** *(Current Live Translation System)*
   - Multi-tier D1 + Edge Translation Caching diagrams (`flowchart TD`, `sequenceDiagram`) — also exported as [PDF](../TRANSLATION_CACHING_ARCHITECTURE.pdf).
4. **[MERMAID_CACHING_DIAGRAM.html](../MERMAID_CACHING_DIAGRAM.html)** *(General Caching Overview)*
   - Caching flowchart & sequence overview — also exported as [PDF](../MERMAID_CACHING_DIAGRAM.pdf).

