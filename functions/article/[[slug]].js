import { resolveArticleIso, toIsoDate } from '../../cloudflare/seoHelper.js';

const SUPPORTED_SEO_LANGS = ['en', 'hi', 'bn', 'mr', 'te', 'ta', 'gu', 'kn', 'ml', 'pa', 'or', 'as', 'ur', 'fr', 'it', 'ja', 'id', 'zh-TW', 'ru'];

function normalizeSeoLang(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean.toLowerCase() === 'zh-tw') return 'zh-TW';
  return clean.toLowerCase();
}

function stripMarkdownForMeta(text, maxLen = 165) {
  const clean = String(text || '')
    .replace(/!\[.*?\]\(.*?\)/g, '')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/\+{2,3}|[*#_`~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3).trim()}...`;
}

function isArticlePublicNow(art) {
  if (!art) return false;
  if (art.status === 'published' || !art.status) return true;
  if (art.status === 'scheduled' && art.scheduledPublishTime) {
    const raw = String(art.scheduledPublishTime).trim();
    const norm = /Z$|[+-]\d{2}:?\d{2}$/i.test(raw) ? raw : `${raw}+05:30`;
    const ms = Date.parse(norm);
    return !Number.isNaN(ms) && ms <= Date.now();
  }
  return false;
}

function escapeJsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

export async function onRequestGet({ request, env, params }) {
  const reqUrl = new URL(request.url);
  const origin = reqUrl.origin;

  const baseRes = await env.ASSETS.fetch(new Request(`${origin}/`, { headers: request.headers }));
  if (!baseRes.ok || !env.DB) return baseRes;

  const slugParts = Array.isArray(params?.slug) ? params.slug : (params?.slug ? [params.slug] : []);
  const rawSlug = decodeURIComponent(slugParts.join('/')).trim();
  if (!rawSlug) return baseRes;

  let art = null;
  try {
    const row = await env.DB.prepare('SELECT data_json FROM articles WHERE slug = ? OR id = ? LIMIT 1')
      .bind(rawSlug, rawSlug)
      .first();
    if (row?.data_json) art = JSON.parse(row.data_json);
  } catch (_e) {
    return baseRes;
  }

  if (!isArticlePublicNow(art)) return baseRes;

  const reqLang = normalizeSeoLang(reqUrl.searchParams.get('lang'));
  const origLang = normalizeSeoLang(art.originalLanguage || 'hi') || 'hi';
  let metaTitle = String(art.title || 'PUBLIC SPARK').trim();
  let metaDesc = stripMarkdownForMeta(art.summary || art.content || '', 165);
  let ssrBodyText = String(art.content || art.summary || '').trim();
  let activeLang = origLang;

  if (reqLang && reqLang !== origLang) {
    try {
      const tr = await env.DB.prepare('SELECT title, summary, body FROM translations WHERE cache_key = ? AND status = ?')
        .bind(`${art.id}:${reqLang}`, 'done')
        .first();
      if (tr?.title) {
        metaTitle = String(tr.title).trim();
        metaDesc = stripMarkdownForMeta(tr.summary || tr.body || metaDesc, 165);
        if (tr.body || tr.summary) ssrBodyText = String(tr.body || tr.summary).trim();
        activeLang = reqLang;
      }
    } catch (_e) {}
  }

  const escapeAttr = (v) => String(v || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const encodedSlug = encodeURIComponent(art.slug || art.id);
  const baseArticleUrl = `${origin}/article/${encodedSlug}`;
  const canonicalUrl = `${baseArticleUrl}${activeLang !== origLang ? `?lang=${encodeURIComponent(activeLang)}` : ''}`;
  const hreflangLinks = [
    `<link rel="alternate" hreflang="x-default" href="${escapeAttr(baseArticleUrl)}" />`,
    ...SUPPORTED_SEO_LANGS.map((code) => {
      const href = code === origLang ? baseArticleUrl : `${baseArticleUrl}?lang=${encodeURIComponent(code)}`;
      return `<link rel="alternate" hreflang="${escapeAttr(code)}" href="${escapeAttr(href)}" />`;
    })
  ].join('\n    ');
  const rawImg = String(art.featured_image || art.image || '').trim();
  const imageUrl = rawImg && !rawImg.startsWith('data:')
    ? (rawImg.startsWith('http') ? rawImg : `${origin}${rawImg.startsWith('/') ? '' : '/'}${rawImg}`)
    : `${origin}/logo.png`;

  const publishedIso = resolveArticleIso(art);
  const modifiedIso = toIsoDate(art.updatedAt || art.updated_at, publishedIso);
  const authorName = typeof art.author === 'object' && art.author !== null
    ? String(art.author.name || 'PublicSpark Desk')
    : String(art.author || 'PublicSpark Desk');
  const categoryName = String(art.category || 'News');

  const newsArticleJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'NewsArticle',
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonicalUrl },
    headline: metaTitle.slice(0, 110),
    description: metaDesc,
    image: [imageUrl],
    datePublished: publishedIso,
    dateModified: modifiedIso,
    inLanguage: activeLang,
    articleSection: categoryName,
    speakable: {
      '@type': 'SpeakableSpecification',
      xpath: [
        '/html/head/title',
        "/html/head/meta[@name='description']/@content"
      ]
    },
    author: { '@type': 'Person', name: authorName },
    publisher: {
      '@type': 'NewsMediaOrganization',
      name: 'PUBLIC SPARK',
      url: origin,
      logo: { '@type': 'ImageObject', url: `${origin}/logo.png` }
    }
  };

  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${origin}/` },
      { '@type': 'ListItem', position: 2, name: categoryName, item: `${origin}/?category=${encodeURIComponent(art.category_slug || categoryName)}` },
      { '@type': 'ListItem', position: 3, name: metaTitle, item: canonicalUrl }
    ]
  };

  const isFactChecked = Boolean(art.factCheck || art.factChecked || art.isFactChecked || art.fact_check_status === 'verified');
  const claimReviewJsonLd = isFactChecked ? {
    '@context': 'https://schema.org',
    '@type': 'ClaimReview',
    url: canonicalUrl,
    claimReviewed: String(art.factCheckClaim || metaTitle).slice(0, 200),
    datePublished: publishedIso,
    author: {
      '@type': 'NewsMediaOrganization',
      name: 'PUBLIC SPARK',
      url: origin
    },
    reviewRating: {
      '@type': 'Rating',
      ratingValue: 5,
      bestRating: 5,
      worstRating: 1,
      alternateName: 'Verified'
    }
  } : null;

  const fullPageTitle = `${metaTitle} - PUBLIC SPARK`;

  const ssrParagraphsHtml = ssrBodyText
    .replace(/!\[.*?\]\(.*?\)/g, '')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/\+{2,3}|[*#_`~>]/g, '')
    .split(/\n+/)
    .map(p => p.trim())
    .filter(Boolean)
    .slice(0, 40)
    .map(p => `<p>${escapeAttr(p)}</p>`)
    .join('\n      ');

  const ssrArticleHtml = `
    <main style="max-width:780px;margin:2rem auto;padding:1rem;font-family:sans-serif;line-height:1.7;color:#111;">
      <article>
        <p style="font-size:0.85rem;color:#B81D13;font-weight:700;">${escapeAttr(categoryName)} | PUBLIC SPARK</p>
        <h1 style="font-size:1.8rem;line-height:1.3;margin:0.5rem 0;">${escapeAttr(metaTitle)}</h1>
        <p style="font-size:0.85rem;color:#555;">By ${escapeAttr(authorName)} | Published ${escapeAttr(publishedIso)}</p>
        <img src="${escapeAttr(imageUrl)}" alt="${escapeAttr(metaTitle)}" style="max-width:100%;height:auto;margin:1rem 0;" />
        ${metaDesc ? `<p><strong>${escapeAttr(metaDesc)}</strong></p>` : ''}
        ${ssrParagraphsHtml}
      </article>
    </main>
  `;

  const rewriter = new HTMLRewriter()
    .on('html', {
      element(el) {
        el.setAttribute('lang', activeLang);
      }
    })
    .on('title', {
      element(el) {
        el.setInnerContent(fullPageTitle);
      }
    })
    .on('meta[name="description"]', {
      element(el) {
        el.setAttribute('content', metaDesc);
      }
    })
    .on('link[rel="canonical"]', {
      element(el) {
        el.setAttribute('href', canonicalUrl);
      }
    })
    .on('meta[property="og:title"]', {
      element(el) {
        el.setAttribute('content', metaTitle);
      }
    })
    .on('meta[property="og:description"]', {
      element(el) {
        el.setAttribute('content', metaDesc);
      }
    })
    .on('meta[property="og:type"]', {
      element(el) {
        el.setAttribute('content', 'article');
      }
    })
    .on('meta[property="og:url"]', {
      element(el) {
        el.setAttribute('content', canonicalUrl);
      }
    })
    .on('meta[property="og:image"]', {
      element(el) {
        el.setAttribute('content', imageUrl);
      }
    })
    .on('meta[name="twitter:title"]', {
      element(el) {
        el.setAttribute('content', metaTitle);
      }
    })
    .on('meta[name="twitter:description"]', {
      element(el) {
        el.setAttribute('content', metaDesc);
      }
    })
    .on('meta[name="twitter:image"]', {
      element(el) {
        el.setAttribute('content', imageUrl);
      }
    })
    .on('head', {
      element(el) {
        el.append(
          `\n    <meta property="og:locale" content="${escapeAttr(activeLang)}" />\n` +
          `    ${hreflangLinks}\n` +
          `    <meta property="article:published_time" content="${escapeAttr(publishedIso)}" />\n` +
          `    <meta property="article:modified_time" content="${escapeAttr(modifiedIso)}" />\n` +
          `    <meta property="article:section" content="${escapeAttr(categoryName)}" />\n` +
          `    <script type="application/ld+json">${escapeJsonLd(newsArticleJsonLd)}</script>\n` +
          `    <script type="application/ld+json">${escapeJsonLd(breadcrumbJsonLd)}</script>\n` +
          (claimReviewJsonLd ? `    <script type="application/ld+json">${escapeJsonLd(claimReviewJsonLd)}</script>\n` : ''),
          { html: true }
        );
      }
    })
    .on('div#root', {
      element(el) {
        el.setInnerContent(ssrArticleHtml, { html: true });
      }
    });

  const transformed = rewriter.transform(baseRes);
  const headers = new Headers(transformed.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'public, max-age=120, s-maxage=900, stale-while-revalidate=1800');
  return new Response(transformed.body, { status: 200, headers });
}

