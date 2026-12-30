/**
 * PublicSpark Newsroom - Free Google Apps Script Translation Web App
 * Zero Credit Card Required. Uses official Google LanguageApp.translate()
 * Free Quota: 5,000 calls/day (@gmail.com) | 20,000 calls/day (Workspace)
 *
 * Setup (2 minutes, Zero Credit Card):
 *   1. Open https://script.google.com -> New Project (e.g. "PublicSpark Translator").
 *   2. Paste this entire file.
 *   3. Replace PASTE_YOUR_TRANSLATE_SECRET_HERE below with any strong random secret
 *      (or set APPS_SCRIPT_TRANSLATE_SECRET in Project Settings -> Script Properties).
 *   4. Run testTranslatorNow() once in the editor and click "Allow" to grant permissions.
 *   5. Click "Deploy" -> "New deployment":
 *      - Type: Web app
 *      - Execute as: Me
 *      - Who has access: Anyone
 *   6. Copy the Web App URL (ends with /exec) and add to Cloudflare Pages Environment Variables:
 *      - APPS_SCRIPT_TRANSLATE_URL = https://script.google.com/macros/s/.../exec
 *      - APPS_SCRIPT_TRANSLATE_SECRET = <same secret>
 */

const CONFIG = {
  APPS_SCRIPT_TRANSLATE_SECRET: 'PASTE_YOUR_TRANSLATE_SECRET_HERE',
  CHUNK_CHAR_LIMIT: 4000,
  MYMEMORY_EMAIL: 'publicspark.in@gmail.com'
};

function getConfiguredSecret_() {
  const propSecret = PropertiesService.getScriptProperties().getProperty('APPS_SCRIPT_TRANSLATE_SECRET');
  if (propSecret && propSecret.trim()) return propSecret.trim();
  return String(CONFIG.APPS_SCRIPT_TRANSLATE_SECRET || '').trim();
}

function normalizeGasLang_(code, isSource) {
  const raw = String(code || '').trim();
  const lower = raw.toLowerCase();
  if (!raw || lower === 'auto') {
    return isSource ? '' : 'hi';
  }
  if (lower === 'zh-tw' || lower === 'zh_tw') return 'zh-TW';
  if (lower === 'zh-cn' || lower === 'zh_cn') return 'zh-CN';
  return lower;
}

function splitForGas_(text, maxChars) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  if (raw.length <= maxChars) return [raw];

  const pieces = [];
  const paragraphs = raw.split(/(\n+)/);
  let current = '';

  for (let i = 0; i < paragraphs.length; i++) {
    const part = paragraphs[i];
    if (!part) continue;
    if ((current + part).length <= maxChars) {
      current += part;
      continue;
    }
    if (current) {
      pieces.push(current);
      current = '';
    }
    if (part.length <= maxChars) {
      current = part;
      continue;
    }
    const tokens = part.split(/([।.?!]\s+|\s+)/);
    for (let j = 0; j < tokens.length; j++) {
      const tok = tokens[j];
      if (!tok) continue;
      if ((current + tok).length <= maxChars) {
        current += tok;
      } else {
        if (current) pieces.push(current);
        if (tok.length <= maxChars) {
          current = tok;
        } else {
          for (let k = 0; k < tok.length; k += maxChars) {
            const slice = tok.slice(k, k + maxChars);
            if (k + maxChars < tok.length) pieces.push(slice);
            else current = slice;
          }
        }
      }
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function translateChunkFallback_(chunk, srcLang, tgtLang) {
  const sl = srcLang || (/[\u0900-\u097F]/.test(chunk) ? 'hi' : 'en');
  if (sl.toLowerCase() === tgtLang.toLowerCase()) return chunk;

  // MyMemory GET API caps each query at 500 chars and Hindi UTF-8 expands ~9x when URL-encoded;
  // keep sub-chunks <= 280 chars so the GET URL never hits server length limits.
  const subChunks = splitForGas_(chunk, 280);
  const out = subChunks.map(function (part) {
    if (!part || !part.trim()) return part;
    Utilities.sleep(250);
    const emailParam = CONFIG.MYMEMORY_EMAIL ? '&de=' + encodeURIComponent(CONFIG.MYMEMORY_EMAIL) : '';
    const url = 'https://api.mymemory.translated.net/get?q=' +
      encodeURIComponent(part.trim()) +
      '&langpair=' + encodeURIComponent(sl + '|' + tgtLang) +
      emailParam;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = UrlFetchApp.fetch(url, {
          method: 'get',
          muteHttpExceptions: true
        });
        const code = res.getResponseCode();
        if (code === 429 && attempt === 0) {
          Utilities.sleep(1200);
          continue;
        }
        if (code !== 200) return part;
        const data = JSON.parse(res.getContentText());
        const translated = data && data.responseData && data.responseData.translatedText;
        if (translated && String(translated).indexOf('MYMEMORY WARNING') === -1) {
          return translated;
        }
        return part;
      } catch (_e) {
        if (attempt === 0) Utilities.sleep(800);
      }
    }
    return part;
  });
  return out.join(' ');
}

function translateTextWithGas_(text, srcLang, tgtLang) {
  const raw = String(text || '');
  if (!raw.trim()) return '';
  if (srcLang && srcLang === tgtLang) return raw;

  const chunks = splitForGas_(raw, CONFIG.CHUNK_CHAR_LIMIT);
  let callsUsed = 0;
  const translatedChunks = chunks.map(function (chunk) {
    if (!chunk || !chunk.trim()) return chunk;
    callsUsed++;
    try {
      return LanguageApp.translate(chunk, srcLang, tgtLang);
    } catch (_langErr) {
      return translateChunkFallback_(chunk, srcLang, tgtLang);
    }
  });

  return {
    text: translatedChunks.join(''),
    callsUsed: callsUsed
  };
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return jsonOut_({
    success: true,
    service: 'PublicSpark Google Apps Script Translator',
    status: 'online'
  });
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const configuredSecret = getConfiguredSecret_();
    const providedSecret = String(body.secret || '').trim();

    if (!configuredSecret || configuredSecret === 'PASTE_YOUR_TRANSLATE_SECRET_HERE' || providedSecret !== configuredSecret) {
      return jsonOut_({ success: false, error: 'Unauthorized' });
    }

    const srcLang = normalizeGasLang_(body.sourceLang || body.sl || 'auto', true);
    const tgtLang = normalizeGasLang_(body.targetLang || body.tl || 'hi', false);
    const inputTexts = Array.isArray(body.texts) ? body.texts : [String(body.text || '')];

    let totalCalls = 0;
    const translations = inputTexts.map(function (item) {
      const str = String(item || '');
      if (!str.trim()) return '';
      const res = translateTextWithGas_(str, srcLang, tgtLang);
      if (typeof res === 'string') return res;
      totalCalls += res.callsUsed || 0;
      return res.text;
    });

    return jsonOut_({
      success: true,
      sourceLang: srcLang || 'auto',
      targetLang: tgtLang,
      callsUsed: totalCalls,
      translations: translations
    });
  } catch (err) {
    return jsonOut_({
      success: false,
      error: err && err.message ? err.message : 'Translation failed'
    });
  }
}

function testTranslatorNow() {
  const sampleEnToHi = translateTextWithGas_('Breaking news: PublicSpark newsroom is live across 19 languages.', 'en', 'hi');
  const sampleHiToBn = translateTextWithGas_('बड़ी खबर: पब्लिकस्पार्क न्यूज़ रूम अब 19 भाषाओं में उपलब्ध है।', 'hi', 'bn');
  const sampleHiToAs = translateTextWithGas_('बड़ी खबर: पब्लिकस्पार्क न्यूज़ रूम अब 19 भाषाओं में उपलब्ध है।', 'hi', 'as');
  Logger.log('EN -> HI: ' + JSON.stringify(sampleEnToHi));
  Logger.log('HI -> BN: ' + JSON.stringify(sampleHiToBn));
  Logger.log('HI -> AS: ' + JSON.stringify(sampleHiToAs));
}

