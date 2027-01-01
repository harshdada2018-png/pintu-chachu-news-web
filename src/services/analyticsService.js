/**
 * PublicSpark Newsroom Analytics Service
 * Real-time view logging, heartbeat monitoring, and analytics reporting APIs.
 */

const API_BASE_URL = '';
const VISITOR_ID_KEY = 'ps_visitor_id_v1';

function getOrCreateVisitorId() {
  try {
    let id = localStorage.getItem(VISITOR_ID_KEY);
    if (!id) {
      id = `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(VISITOR_ID_KEY, id);
    }
    return id;
  } catch (_e) {
    return '';
  }
}

/**
 * Start a new reading view session when user opens an article card/reader.
 * @param {string|number} articleId 
 * @returns {Promise<{ sessionId: string, country: string }>}
 */
export async function startViewSession(articleId) {
  // Zero-call local session generator (view + active duration flushed in 1 beacon on exit)
  const localSessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    sessionStorage.setItem(`ps_sess_${articleId}`, localSessionId);
  } catch (_e) {
    // Ignore storage quota errors
  }
  return { sessionId: localSessionId, country: 'IN' };
}

/**
 * Send periodic heartbeat ping while user is actively on article page.
 * @param {string} sessionId 
 * @param {number} scrollDepth 
 */
export async function sendHeartbeat(sessionId, scrollDepth = 0) {
  if (!sessionId) return;
  try {
    await fetch(`${API_BASE_URL}/api/views/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, scrollDepth })
    });
  } catch (e) {
    // Silent catch for background heartbeat
  }
}

/**
 * Flush final reading duration and scroll depth when tab closes or component unmounts.
 * Uses navigator.sendBeacon for maximum reliability during unload.
 * @param {string} sessionId 
 * @param {number} readDurationSeconds 
 * @param {number} scrollDepth 
 */
export function endViewSession(sessionId, readDurationSeconds = 0, scrollDepth = 0, articleId = null, articleTitle = null, isRepeatRead = false) {
  if (!sessionId) return;
  const payload = JSON.stringify({
    sessionId,
    readDurationSeconds,
    scrollDepth,
    articleId: articleId ? String(articleId) : null,
    articleTitle: articleTitle ? String(articleTitle) : null,
    isRepeatRead: Boolean(isRepeatRead),
    visitorId: getOrCreateVisitorId()
  });
  
  if (navigator.sendBeacon) {
    const blob = new Blob([payload], { type: 'application/json' });
    navigator.sendBeacon(`${API_BASE_URL}/api/views/end`, blob);
  } else {
    fetch(`${API_BASE_URL}/api/views/end`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true
    }).catch(() => {});
  }
}

/**
 * Fetch top-level dashboard analytics metrics and country breakdown.
 */
export async function fetchAnalyticsOverview(period = 'week') {
  try {
    const res = await fetch(`${API_BASE_URL}/api/analytics/overview?period=${encodeURIComponent(period)}&_t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.warn('[AnalyticsService] fetchAnalyticsOverview fallback:', err.message);
  }

  // Real empty state if server is unreachable (no fake dummy numbers)
  return {
    totalViews: 0,
    uniqueReaders: 0,
    avgReadTimeSeconds: 0,
    countryBreakdown: {},
    recentTrend: [],
    hourlyBreakdown: []
  };
}

/**
 * Fetch top trending articles for given time period (day | week | month).
 * @param {string} period 
 */
export async function fetchTrendingArticles(period = 'week') {
  try {
    const res = await fetch(`${API_BASE_URL}/api/analytics/trending?period=${encodeURIComponent(period)}&_t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.warn('[AnalyticsService] fetchTrendingArticles fallback:', err.message);
  }

  return {
    period,
    trending: []
  };
}

/**
 * Toggle like state for an article (Like / Unlike).
 * @param {string|number} articleId 
 * @param {string} sessionId 
 */
export async function toggleArticleLike(articleId, sessionId = null) {
  try {
    const res = await fetch(`${API_BASE_URL}/api/likes/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ articleId: String(articleId), sessionId })
    });
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.warn('[AnalyticsService] toggleArticleLike fallback:', err.message);
  }

  // Local fallback
  return { articleId: String(articleId), totalLikes: 1, isLiked: true, status: 'fallback' };
}

/**
 * Fetch like count and status for an article.
 * @param {string|number} articleId 
 * @param {string} sessionId 
 */
export async function fetchArticleLikes(articleId, sessionId = null) {
  try {
    const url = `${API_BASE_URL}/api/likes/article/${articleId}${sessionId ? `?sessionId=${sessionId}` : ''}`;
    const res = await fetch(url);
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.warn('[AnalyticsService] fetchArticleLikes fallback:', err.message);
  }

  return { articleId: String(articleId), totalLikes: 0, isLiked: false };
}

/**
 * Fetch country breakdown stats (Views, Likes & Engagement Rate per country).
 */
export async function fetchCountryBreakdown() {
  try {
    const res = await fetch(`${API_BASE_URL}/api/analytics/country-breakdown?_t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      return data.countries || [];
    }
  } catch (err) {
    console.warn('[AnalyticsService] fetchCountryBreakdown fallback:', err.message);
  }

  return [];
}
