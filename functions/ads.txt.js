export async function onRequestGet({ env }) {
  let publisherId = 'pub-1680404956367646';
  try {
    if (env?.DB) {
      const row = await env.DB.prepare("SELECT value_json FROM kv_store WHERE store_key = 'settings'").first();
      if (row?.value_json) {
        const settings = JSON.parse(row.value_json);
        const raw = String(
          settings?.monetization?.adSensePublisherId ||
          settings?.ads?.adSensePublisherId ||
          ''
        ).trim();
        if (/^ca-pub-\d{16}$/i.test(raw)) {
          publisherId = raw.replace(/^ca-/i, '');
        } else if (/^pub-\d{16}$/i.test(raw)) {
          publisherId = raw;
        }
      }
    }
  } catch (_err) {
    // Non-blocking fallback if kv_store is unavailable
  }

  const body = publisherId
    ? `google.com, ${publisherId}, DIRECT, f08c47fec0942fa0\n`
    : '# Configure your AdSense Publisher ID (ca-pub-XXXXXXXXXXXXXXXX) in Admin -> Monetization Desk.\n';

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, s-maxage=3600'
    }
  });
}

