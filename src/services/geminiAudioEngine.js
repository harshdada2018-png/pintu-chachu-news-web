/**
 * Gemini 1-Call Broadcast Audio TTS Engine
 * Minimal-quota single-call audio synthesis with soothing broadcast intro chime:
 *  - 0ms Intro Bell Chime (/audio/chime.wav, 1.80s) played synchronously inside user gesture
 *  - Parallel single /api/tts/generate call synthesizing Title + Highlights + Full Body once
 *  - Shared D1 / Disk / Session caching across readers (1 Gemini call total per article+lang)
 *  - Auto-fallback to native browser speech if TTS quota is exhausted or audio fails
 */

let activeAudio = null;
let currentClipType = null; // 'chime' | 'full_story' | null
let activeRate = 1.0;
let activeSessionId = 0;
let isPausedByUser = false;
const sessionAudioUrlCache = new Map();
const MAX_SESSION_AUDIO_CACHE = 30;
const inFlightPartPromises = new Map();
const activeBackgroundWarmers = new Set();

function readSessionAudioUrl(key) {
  return sessionAudioUrlCache.get(key) || null;
}

function saveSessionAudioUrl(key, audioUrl) {
  if (!key || !audioUrl) return;
  if (sessionAudioUrlCache.has(key)) sessionAudioUrlCache.delete(key);
  sessionAudioUrlCache.set(key, audioUrl);
  if (sessionAudioUrlCache.size > MAX_SESSION_AUDIO_CACHE) {
    const oldestKey = sessionAudioUrlCache.keys().next().value;
    if (oldestKey) sessionAudioUrlCache.delete(oldestKey);
  }
}

export function getTwoStagePlaybackRate() {
  return activeRate;
}

export function setTwoStagePlaybackRate(rate) {
  activeRate = rate;
  if (activeAudio && currentClipType === 'full_story') {
    try {
      activeAudio.playbackRate = rate;
    } catch (e) {}
  }
}

export function pauseTwoStageAudio() {
  isPausedByUser = true;
  if (activeAudio) {
    try {
      activeAudio.pause();
    } catch (e) {}
  }
}

export function resumeTwoStageAudio() {
  isPausedByUser = false;
  if (activeAudio && activeAudio.src && currentClipType && activeAudio.paused) {
    try {
      const p = activeAudio.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err) => console.warn('[TTS Resume Error]', err.message));
      }
      return true;
    } catch (_e) {}
  }
  return false;
}

export function stopTwoStageAudio() {
  activeSessionId++;
  isPausedByUser = false;
  if (activeAudio) {
    try {
      activeAudio.onplay = null;
      activeAudio.ontimeupdate = null;
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.pause();
      activeAudio.currentTime = 0;
      activeAudio.removeAttribute('src');
      activeAudio.load();
    } catch (e) {}
    activeAudio = null;
  }
  currentClipType = null;
}

export function seekTwoStageAudio(seconds) {
  if (activeAudio && currentClipType === 'full_story' && !isNaN(seconds)) {
    try {
      activeAudio.currentTime = seconds;
    } catch (e) {}
  }
}

function sanitizeClientSpeechText(rawText) {
  return String(rawText || '')
    .replace(/!\[.*?\]\(.*?\)/g, '')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/Full investigative briefing[^\n.]*/gi, '')
    .replace(/\+{2,3}/g, '')
    .replace(/[#*`_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitClientSpeechChunks(rawText, firstChunkChars = 1800, nextChunkChars = 3600, maxChunks = 4) {
  let remaining = sanitizeClientSpeechText(rawText);
  const chunks = [];
  while (remaining.length > 0 && chunks.length < maxChunks) {
    const chunkChars = chunks.length === 0 ? firstChunkChars : nextChunkChars;
    if (remaining.length <= chunkChars) {
      chunks.push(remaining);
      break;
    }
    const slice = remaining.slice(0, chunkChars);
    const boundary = Math.max(
      slice.lastIndexOf('।'),
      slice.lastIndexOf('. '),
      slice.lastIndexOf('? '),
      slice.lastIndexOf('! '),
      slice.lastIndexOf('\n')
    );
    const spaceIdx = slice.lastIndexOf(' ');
    const splitAt = boundary > Math.floor(chunkChars * 0.6)
      ? boundary + 1
      : (spaceIdx > Math.floor(chunkChars * 0.75) ? spaceIdx + 1 : chunkChars);
    const piece = slice.slice(0, splitAt).trim();
    if (!piece) break;
    chunks.push(piece);
    remaining = remaining.slice(piece.length).trim();
  }
  return chunks;
}

function fetchTtsClip(payload, timeoutMs = 90000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch('/api/tts/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: controller.signal,
    body: JSON.stringify(payload)
  })
    .then(r => r.json())
    .catch(() => null)
    .finally(() => clearTimeout(timer));
}

/**
 * Start Audio Playback with 1.80s Broadcast Intro Bell.
 * - Normal articles (<= 4500 chars): single-call full_story synthesis + cache.
 * - Long articles (> 4500 chars): uses cached full_story if ready, else streams
 *   3500-char AI chunks sequentially (play part_0 while generating part_1, etc.).
 */
export async function playTwoStageAudio({
  articleId,
  lang = 'hi',
  title = '',
  highlights = [],
  body = '',
  onStart,
  onPlay,
  onTimeUpdate,
  onClipChange,
  onClipLoading,
  onEnd,
  onError,
  onFallbackToBrowser
}) {
  stopTwoStageAudio();
  const sessionId = ++activeSessionId;
  isPausedByUser = false;

  // Guardrail: Audio TTS currently enabled only for Hindi ('hi') and English ('en')
  const baseLang = String(lang || '').trim().toLowerCase().split(/[-_]/)[0];
  if (!['hi', 'en'].includes(baseLang)) {
    if (onEnd) onEnd();
    return { fallback: false, hidden: true };
  }

  const fullStoryKey = `${articleId || 'general'}_${baseLang}_full_story`;
  const hlText = Array.isArray(highlights) ? highlights.filter(Boolean).join('. ') : '';
  const combinedSpeech = sanitizeClientSpeechText([title, hlText, body].filter(Boolean).join('. ').trim());
  const isLongArticle = combinedSpeech.length > 4500;
  const speechChunks = isLongArticle ? splitClientSpeechChunks(combinedSpeech, 1800, 3600, 4) : [];

  // Synchronously create blessed Audio element inside user click gesture
  const audio = new Audio();
  activeAudio = audio;

  if (onStart) onStart();

  let chunkMode = false;
  let currentChunkIdx = 0;
  let nextChunkPromise = null;

  const fetchChunkAudio = (idx) => {
    if (idx < 0 || idx >= speechChunks.length) return Promise.resolve(null);
    const partKey = `${articleId || 'general'}_${baseLang}_part_${idx}`;
    const cachedPartUrl = readSessionAudioUrl(partKey);
    if (cachedPartUrl) {
      return Promise.resolve({ audio_url: cachedPartUrl, status: 'done', isCached: true });
    }
    if (inFlightPartPromises.has(partKey)) {
      return inFlightPartPromises.get(partKey);
    }
    const p = fetchTtsClip({
      article_id: articleId,
      lang: baseLang,
      clip_type: `part_${idx}`,
      text: speechChunks[idx]
    }, 90000).then((res) => {
      if (res && res.audio_url) saveSessionAudioUrl(partKey, res.audio_url);
      return res;
    }).finally(() => {
      inFlightPartPromises.delete(partKey);
    });
    inFlightPartPromises.set(partKey, p);
    return p;
  };

  const ensureRemainingPartsCached = () => {
    const warmKey = `${articleId || 'general'}_${baseLang}`;
    if (activeBackgroundWarmers.has(warmKey) || speechChunks.length <= 1) return;
    activeBackgroundWarmers.add(warmKey);
    (async () => {
      try {
        for (let i = 1; i < speechChunks.length; i++) {
          const res = await fetchChunkAudio(i);
          if (!res || !res.audio_url || res.status === 'quota_exhausted') break;
        }
      } finally {
        activeBackgroundWarmers.delete(warmKey);
      }
    })();
  };

  const cachedUrl = readSessionAudioUrl(fullStoryKey);
  const fullStoryPromise = cachedUrl
    ? Promise.resolve({ audio_url: cachedUrl, status: 'done', isCached: true })
    : (isLongArticle
        ? fetchTtsClip({
            article_id: articleId,
            lang: baseLang,
            clip_type: 'full_story',
            prefer_cached_only: true
          }, 15000).then((checkRes) => {
            if (checkRes && checkRes.audio_url) return checkRes;
            chunkMode = true;
            return fetchChunkAudio(0);
          })
        : fetchTtsClip({
            article_id: articleId,
            lang: baseLang,
            clip_type: 'full_story',
            title,
            highlights,
            body
          }, 100000));

  let fullStoryStarted = false;

  async function playResolvedAudio(data, cacheKeyForChunk, prefetchIdx = -1) {
    if (sessionId !== activeSessionId || !activeAudio) {
      if (onClipLoading) onClipLoading(false);
      return;
    }

    if (!data || !data.audio_url || data.fallback === 'browser' || data.status === 'quota_exhausted') {
      nextChunkPromise = null;
      console.warn('[Gemini TTS] Audio unavailable or quota exhausted. Switching smoothly to browser voice...');
      if (onClipLoading) onClipLoading(false);
      if (isPausedByUser) return;
      if (onFallbackToBrowser) {
        onFallbackToBrowser('full_story');
      } else if (onError) {
        onError(new Error(data?.error || 'Gemini TTS unavailable'));
      }
      return;
    }

    saveSessionAudioUrl(cacheKeyForChunk, data.audio_url);
    activeAudio.src = data.audio_url;
    activeAudio.playbackRate = activeRate;

    if (prefetchIdx >= 0 && prefetchIdx < speechChunks.length) {
      nextChunkPromise = fetchChunkAudio(prefetchIdx);
      if (chunkMode && prefetchIdx === 1) {
        ensureRemainingPartsCached();
      }
    } else {
      nextChunkPromise = null;
    }

    if (isPausedByUser) {
      if (onClipLoading) onClipLoading(false);
      return;
    }

    try {
      await activeAudio.play();
      if (onClipLoading) onClipLoading(false);
    } catch (playErr) {
      if (playErr && playErr.name === 'AbortError' && sessionId === activeSessionId && activeAudio) {
        await new Promise(r => setTimeout(r, 30));
        if (sessionId === activeSessionId && activeAudio) {
          try {
            await activeAudio.play();
            if (onClipLoading) onClipLoading(false);
            return;
          } catch (_retryErr) {}
        }
      }
      console.error('[TTS Full Story Playback Error]', playErr?.message || playErr);
      sessionAudioUrlCache.delete(cacheKeyForChunk);
      if (onClipLoading) onClipLoading(false);
      if (onFallbackToBrowser) {
        onFallbackToBrowser('full_story');
      } else if (onEnd) {
        onEnd();
      }
    }
  }

  async function playFullStory() {
    if (fullStoryStarted || sessionId !== activeSessionId || !activeAudio) return;
    fullStoryStarted = true;

    currentClipType = 'full_story';
    if (onClipChange) onClipChange('full_story');
    if (onClipLoading) onClipLoading(true);

    let data = null;
    try {
      data = await fullStoryPromise;
    } catch (_e) {}

    if (chunkMode) {
      currentChunkIdx = 0;
      await playResolvedAudio(data, `${articleId || 'general'}_${baseLang}_part_0`, 1);
    } else {
      await playResolvedAudio(data, fullStoryKey, -1);
    }
  }

  audio.onplay = () => {
    if (sessionId !== activeSessionId) return;
    if (currentClipType === 'full_story' && onClipLoading) onClipLoading(false);
    if (onPlay) onPlay();
  };

  audio.ontimeupdate = () => {
    if (sessionId !== activeSessionId || !activeAudio) return;
    if (currentClipType !== 'full_story') return;
    const cur = activeAudio.currentTime || 0;
    const dur = activeAudio.duration || 0;
    if (onTimeUpdate) onTimeUpdate(cur, dur, currentClipType);
  };

  audio.onended = async () => {
    if (sessionId !== activeSessionId) return;
    if (currentClipType === 'chime') {
      playFullStory();
      return;
    }
    if (currentClipType === 'full_story') {
      if (chunkMode && currentChunkIdx + 1 < speechChunks.length) {
        currentChunkIdx++;
        if (onClipLoading) onClipLoading(true);
        let nextData = null;
        try {
          nextData = nextChunkPromise ? await nextChunkPromise : await fetchChunkAudio(currentChunkIdx);
        } catch (_e) {}
        if (sessionId !== activeSessionId || !activeAudio) return;
        if (nextData && nextData.audio_url) {
          await playResolvedAudio(
            nextData,
            `${articleId || 'general'}_${baseLang}_part_${currentChunkIdx}`,
            currentChunkIdx + 1
          );
          return;
        }
      }
      stopTwoStageAudio();
      if (onEnd) onEnd();
    }
  };

  audio.onerror = (e) => {
    if (sessionId !== activeSessionId) return;
    if (currentClipType === 'chime') {
      playFullStory();
      return;
    }
    sessionAudioUrlCache.delete(chunkMode ? `${articleId || 'general'}_${baseLang}_part_${currentChunkIdx}` : fullStoryKey);
    if (onClipLoading) onClipLoading(false);
    if (onFallbackToBrowser) {
      onFallbackToBrowser('full_story');
    } else if (onError) {
      onError(e);
    }
  };

  // Start soothing 1.80s newsroom intro bell synchronously while 1-call Gemini TTS loads
  currentClipType = 'chime';
  if (onClipChange) onClipChange('chime');
  if (onPlay) onPlay();

  audio.src = '/audio/chime.wav';
  audio.playbackRate = 1.0;

  try {
    await audio.play();
    return { fallback: false };
  } catch (_chimeErr) {
    await playFullStory();
    return { fallback: false };
  }
}
