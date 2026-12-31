import { fetchPublishedArticlesFromD1, resolveArticleIso } from '../cloudflare/seoHelper.js';

export async function onRequestGet({ request, env }) {
  const origin = new URL(request.url).origin;
  const articles = await fetchPublishedArticlesFromD1(env.DB, 20);

  const lines = [
    '# PUBLIC SPARK',
    '',
    '> Independent Digital Newsroom — Unbiased investigative journalism, verified fact-checks, and multi-language news coverage across India (19 languages).',
    '',
    '## Editorial Standards & Verification',
    '- Every investigative report is verified against primary public records, RTI responses, judicial orders, or official gazettes.',
    '- Compliant with Press Council of India (PCI) norms and IT Rules 2021 (India).',
    `- Editorial Code of Ethics & Legal Portal: ${origin}/`,
    `- Full XML Sitemap: ${origin}/sitemap.xml`,
    `- Google News Sitemap (48h): ${origin}/news-sitemap.xml`,
    `- RSS Feed: ${origin}/rss.xml`,
    '',
    '## Latest Verified News Stories',
    ''
  ];

  for (const art of articles) {
    const title = String(art.title || 'Untitled').replace(/\s+/g, ' ').trim();
    const link = `${origin}/article/${encodeURIComponent(art.slug || art.id)}`;
    const pubDate = resolveArticleIso(art).slice(0, 10);
    const cat = String(art.category || 'News').trim();
    const summary = String(art.summary || '')
      .replace(/[*#_`~>+]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    lines.push(`- [${title}](${link}) (${cat}, ${pubDate})${summary ? `: ${summary}` : ''}`);
  }

  return new Response(lines.join('\n'), {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=900'
    }
  });
}

