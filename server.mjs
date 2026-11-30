// Production server for Cloud Run (replaces nginx).
// - Serves the built site from ./dist (with SPA fallback to index.html)
// - POST /api/search: forwards a search to Gemini using the GEMINI_API_KEY env var,
//   so the key stays on the server and is never exposed to visitors.
// No dependencies: uses only Node built-ins (Node 20+).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = process.env.PORT || 8080;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');

// The one official address of the site. Other hostnames that reach this server
// (www. and the *.run.app Cloud Run URL) get a permanent redirect here, so Google
// only ever sees one copy of the site and indexes the real domain.
const CANONICAL_HOST = process.env.CANONICAL_HOST || 'thehiregroundpodcast.com';
const shouldRedirectHost = (host = '') => {
  const h = host.toLowerCase().split(':')[0];
  return h === `www.${CANONICAL_HOST}` || h.endsWith('.run.app');
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
};

// --- Simple per-IP rate limit so the endpoint can't be abused as a free Gemini proxy ---
const RATE_LIMIT = 20;            // requests
const RATE_WINDOW_MS = 60_000;    // per minute
const hits = new Map();
const rateLimited = (ip) => {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > RATE_LIMIT;
};

const sendJson = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const readBody = (req, limit) => new Promise((resolve, reject) => {
  let size = 0;
  const chunks = [];
  req.on('data', c => {
    size += c.length;
    if (size > limit) { reject(new Error('too_large')); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const handleSearch = async (req, res) => {
  if (!GEMINI_API_KEY) return sendJson(res, 503, { error: 'not_configured' });

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
  if (rateLimited(ip)) return sendJson(res, 429, { error: 'rate_limited' });

  let query, videos;
  try {
    ({ query, videos } = JSON.parse(await readBody(req, 500_000)));
  } catch {
    return sendJson(res, 400, { error: 'bad_request' });
  }
  if (typeof query !== 'string' || !query.trim() || query.length > 200 || !Array.isArray(videos) || videos.length > 1000) {
    return sendJson(res, 400, { error: 'bad_request' });
  }

  const catalog = videos.map(v => ({
    id: String(v.id ?? ''),
    title: String(v.title ?? '').slice(0, 300),
    headline: String(v.headline ?? '').slice(0, 300),
    topics: (Array.isArray(v.topics) ? v.topics : []).map(String).slice(0, 30),
    profiles: (Array.isArray(v.profiles) ? v.profiles : []).map(String).slice(0, 30),
    guest: String(v.guest ?? '').slice(0, 100),
    description: String(v.description ?? '').slice(0, 400),
  })).filter(v => v.id);
  const validIds = new Set(catalog.map(v => v.id));

  const prompt = `You are the search engine for "The Hire Ground Podcast", a career-advice podcast.
A visitor typed this search: "${query.replace(/"/g, "'")}"

Return the ids of the episodes that are genuinely relevant to what the visitor is looking for.
Match on meaning, not exact words: related concepts count (e.g. "finance" matches banking, wealth,
Wall Street, fintech), and treat misspellings as the intended word. Order from most to least relevant.
Return an empty array if nothing is relevant. Only use ids from this list.

Episodes (JSON):
${JSON.stringify(catalog)}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: { type: 'ARRAY', items: { type: 'STRING' } },
        },
      }),
      signal: controller.signal,
    });
    if (!r.ok) {
      console.error('Gemini error', r.status, (await r.text()).slice(0, 500));
      return sendJson(res, 502, { error: 'ai_error' });
    }
    const data = await r.json();
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '[]';
    const ids = JSON.parse(text);
    return sendJson(res, 200, { ids: (Array.isArray(ids) ? ids : []).map(String).filter(id => validIds.has(id)) });
  } catch (err) {
    console.error('Gemini request failed', err?.message || err);
    return sendJson(res, 502, { error: 'ai_error' });
  } finally {
    clearTimeout(timeout);
  }
};

// --- Sitemap (/sitemap.xml) built from the live episode database ---
// Lists the homepage plus every episode page, with Google video info, so new
// episodes are picked up automatically. Cached for an hour.
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'thehiregroundpodcastv2';
const SITEMAP_CACHE_MS = 60 * 60_000;
let sitemapCache = { at: 0, xml: '' };

// Must match episodePath() in utils/episodes.ts
const slugify = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');
const episodePath = (v) => `/episodes/${slugify(v.title || '') || 'episode'}-${v.id.slice(0, 8)}`;

const xmlEscape = (s) => String(s ?? '').replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]))
  // strip characters that are invalid in XML
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '');

const cleanYouTubeId = (id) => {
  const m = String(id || '').match(/(?:youtu\.be\/|youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?|shorts)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/i);
  return m ? m[1] : String(id || '').trim();
};

// Read all videos through Firestore's public REST API (videos are publicly readable)
const fetchAllVideos = async () => {
  const videos = [];
  let pageToken = '';
  do {
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/videos?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Firestore ${r.status}`);
    const data = await r.json();
    for (const doc of data.documents || []) {
      const f = doc.fields || {};
      const str = (k) => f[k]?.stringValue ?? '';
      const list = (k) => (f[k]?.arrayValue?.values || []).map(x => x.stringValue).filter(Boolean);
      videos.push({
        id: doc.name.split('/').pop(),
        title: str('title'),
        headline: str('headline'),
        fullDescription: str('fullDescription'),
        transcript: str('transcript'),
        guestName: str('guestName'),
        youtubeId: str('youtubeId'),
        spotifyUrl: str('spotifyUrl'),
        isShort: str('isShort'),
        publishedAt: str('publishedAt'),
        createdAt: f.createdAt?.integerValue ?? f.createdAt?.stringValue ?? f.createdAt?.doubleValue ?? '',
        topics: list('topics'),
        guestProfiles: list('guestProfiles'),
        updateTime: doc.updateTime,
      });
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return videos;
};

const isoDate = (s) => { const d = new Date(s); return isNaN(d) ? null : d.toISOString(); };

// Shared, short-lived cache of all episodes (used by the sitemap and server-rendered pages).
// If Firestore is briefly unreachable, the last good copy keeps being served.
const VIDEOS_CACHE_MS = 5 * 60_000;
let videosCache = { at: 0, videos: null, pending: null };
const getVideos = async () => {
  if (videosCache.videos && Date.now() - videosCache.at < VIDEOS_CACHE_MS) return videosCache.videos;
  if (!videosCache.pending) {
    videosCache.pending = fetchAllVideos()
      .then(videos => {
        videosCache = { at: Date.now(), videos: videos.filter(v => v.id && v.title), pending: null };
        return videosCache.videos;
      })
      .catch(err => {
        videosCache.pending = null;
        if (videosCache.videos) { console.error('Using cached episodes:', err?.message || err); return videosCache.videos; }
        throw err;
      });
  }
  return videosCache.pending;
};

const buildSitemap = async () => {
  const site = `https://${CANONICAL_HOST}`;
  const videos = await getVideos();
  const latest = videos.map(v => v.updateTime).filter(Boolean).sort().pop();
  const urls = [`  <url>\n    <loc>${site}/</loc>${latest ? `\n    <lastmod>${latest}</lastmod>` : ''}\n  </url>`];
  for (const v of videos) {
    const ytId = cleanYouTubeId(v.youtubeId);
    const published = isoDate(v.publishedAt);
    const description = (v.headline || v.fullDescription || v.title).slice(0, 2000);
    const video = /^[A-Za-z0-9_-]{11}$/.test(ytId) ? `
    <video:video>
      <video:thumbnail_loc>https://i.ytimg.com/vi/${ytId}/hqdefault.jpg</video:thumbnail_loc>
      <video:title>${xmlEscape(v.title.slice(0, 100))}</video:title>
      <video:description>${xmlEscape(description)}</video:description>
      <video:player_loc>https://www.youtube.com/embed/${ytId}</video:player_loc>${published ? `
      <video:publication_date>${published}</video:publication_date>` : ''}
    </video:video>` : '';
    urls.push(`  <url>\n    <loc>${xmlEscape(site + episodePath(v))}</loc>${v.updateTime ? `\n    <lastmod>${v.updateTime}</lastmod>` : ''}${video}\n  </url>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">
${urls.join('\n')}
</urlset>
`;
};

const handleSitemap = async (req, res) => {
  let xml = sitemapCache.xml;
  if (!xml || Date.now() - sitemapCache.at > SITEMAP_CACHE_MS) {
    try {
      xml = await buildSitemap();
      sitemapCache = { at: Date.now(), xml };
    } catch (err) {
      console.error('Sitemap build failed', err?.message || err);
      // Serve the last good copy, or at least the homepage
      xml = sitemapCache.xml || `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>https://${CANONICAL_HOST}/</loc>\n  </url>\n</urlset>\n`;
    }
  }
  res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
  res.end(req.method === 'HEAD' ? undefined : xml);
};

// --- Server-rendered HTML for search engines ---
// The site is a React app, but Google should not have to run JavaScript to see a page.
// For "/" and "/episodes/<slug>-<id8>" the server fills index.html with the real
// title, description, canonical URL, link previews, structured data and readable
// content. React then replaces #root with the interactive app as usual.
const SITE_NAME = 'The Hire Ground Podcast';
const SERIES_NAME = 'The Hire Ground Podcast with Tom Castriota';

const htmlEscape = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// JSON-LD inside <script>: escape "<" so text can never close the script tag
const jsonLd = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;
const plain = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => { const t = plain(s); return t.length > n ? `${t.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : t; };
const paragraphs = (text) => String(text || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => `<p>${htmlEscape(l)}</p>`).join('\n');
// Old entries hold placeholders like "Not Available" instead of a transcript
const realTranscript = (t) => (String(t || '').trim().length > 20 ? String(t).trim() : '');

const episodeDate = (v) => isoDate(v.publishedAt) || (v.createdAt ? isoDate(Number(v.createdAt)) : null) || v.updateTime || null;
const displayDate = (iso) => iso ? new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '';
const thumb = (ytId) => `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;

// Replace (or add) head tags in the index.html template
const setHead = (html, { title, description, url, image, type, extra = '', robots }) => {
  const meta = (attr, key, value) => {
    const re = new RegExp(`<meta ${attr}="${key}" content="[^"]*"\\s*/?>`);
    const tag = `<meta ${attr}="${key}" content="${htmlEscape(value)}" />`;
    html = re.test(html) ? html.replace(re, tag) : html.replace('</head>', `    ${tag}\n  </head>`);
  };
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${htmlEscape(title)}</title>`);
  html = html.replace(/<link rel="canonical" href="[^"]*"\s*\/?>/, `<link rel="canonical" href="${htmlEscape(url)}" />`);
  meta('name', 'description', description);
  meta('property', 'og:type', type);
  meta('property', 'og:title', title);
  meta('property', 'og:description', description);
  meta('property', 'og:url', url);
  meta('name', 'twitter:title', title);
  meta('name', 'twitter:description', description);
  if (image) {
    meta('property', 'og:image', image);
    meta('name', 'twitter:image', image);
    meta('name', 'twitter:card', 'summary_large_image');
  }
  if (robots) meta('name', 'robots', robots);
  if (extra) html = html.replace('</head>', `    ${extra}\n  </head>`);
  return html;
};

const setRoot = (html, inner) => html.replace(/<div id="root">\s*<\/div>/, `<div id="root">\n${inner}\n</div>`);

const episodeListItem = (v) => {
  const date = displayDate(episodeDate(v));
  const meta = [v.isShort === 'Y' ? 'Short' : 'Episode', v.guestName, date].filter(Boolean).join(' · ');
  return `<li class="py-2"><a class="font-semibold text-blue-700 hover:underline" href="${htmlEscape(episodePath(v))}">${htmlEscape(v.title)}</a><div class="text-sm text-gray-500">${htmlEscape(meta)}</div></li>`;
};

const byNewest = (a, b) => String(episodeDate(b) || '').localeCompare(String(episodeDate(a) || ''));

const renderHome = (template, videos) => {
  const site = `https://${CANONICAL_HOST}`;
  const sorted = [...videos].sort(byNewest);
  const full = sorted.filter(v => v.isShort !== 'Y');
  const shorts = sorted.filter(v => v.isShort === 'Y');
  const body = `<main class="max-w-4xl mx-auto p-6">
<h1 class="text-3xl font-bold mb-3">${htmlEscape(SERIES_NAME)}</h1>
<p class="text-gray-700 mb-6">Hiring managers and tech leaders from PayPal, Goldman Sachs, Accenture and Google reveal what really gets you hired, promoted and respected in tech, data and fintech careers. Browse every episode and Short below.</p>
<h2 class="text-xl font-bold mt-6 mb-2">Full episodes (${full.length})</h2>
<ul>${full.map(episodeListItem).join('\n')}</ul>
<h2 class="text-xl font-bold mt-6 mb-2">Shorts (${shorts.length})</h2>
<ul>${shorts.map(episodeListItem).join('\n')}</ul>
</main>`;
  const list = jsonLd({
    '@context': 'https://schema.org', '@type': 'ItemList', name: `${SITE_NAME} episodes`,
    itemListElement: sorted.map((v, i) => ({ '@type': 'ListItem', position: i + 1, url: site + episodePath(v), name: v.title })),
  });
  // Title/description already set in index.html; only add the episode list
  return setRoot(template.replace('</head>', `    ${list}\n  </head>`), body);
};

// 2-4 related episodes: most shared topics/profiles, then newest
const relatedTo = (video, videos) => {
  const tags = new Set([...(video.topics || []), ...(video.guestProfiles || [])]);
  return videos
    .filter(v => v.id !== video.id)
    .map(v => ({ v, score: [...(v.topics || []), ...(v.guestProfiles || [])].filter(t => tags.has(t)).length + (v.guestName && v.guestName === video.guestName ? 3 : 0) }))
    .sort((a, b) => b.score - a.score || byNewest(a.v, b.v))
    .slice(0, 4)
    .map(x => x.v);
};

const renderEpisode = (template, video, videos) => {
  const site = `https://${CANONICAL_HOST}`;
  const url = site + episodePath(video);
  const ytId = cleanYouTubeId(video.youtubeId);
  const hasYt = /^[A-Za-z0-9_-]{11}$/.test(ytId);
  const date = episodeDate(video);
  const description = clip(video.headline || video.fullDescription || video.title, 155);
  const transcript = realTranscript(video.transcript);
  const kind = video.isShort === 'Y' ? 'Short' : 'Episode';
  const watchUrl = hasYt ? `https://www.youtube.com/watch?v=${ytId}` : '';

  const videoObject = hasYt ? {
    '@type': 'VideoObject',
    name: video.title,
    description: clip(video.fullDescription || video.headline || video.title, 2000),
    thumbnailUrl: [thumb(ytId)],
    uploadDate: date || undefined,
    embedUrl: `https://www.youtube.com/embed/${ytId}`,
    url: watchUrl,
  } : undefined;
  const ld = jsonLd({
    '@context': 'https://schema.org',
    '@type': 'PodcastEpisode',
    '@id': `${url}#episode`,
    url,
    name: video.title,
    description: clip(video.fullDescription || video.headline || video.title, 2000),
    datePublished: date || undefined,
    partOfSeries: { '@type': 'PodcastSeries', name: SERIES_NAME, url: `${site}/` },
    ...(video.guestName ? { actor: { '@type': 'Person', name: video.guestName } } : {}),
    ...(videoObject ? { associatedMedia: videoObject } : {}),
    ...(transcript ? { transcript: clip(transcript, 5000) } : {}),
  });

  const links = [
    watchUrl && `<a class="text-red-700 hover:underline" href="${htmlEscape(watchUrl)}">Watch on YouTube</a>`,
    video.spotifyUrl && `<a class="text-green-700 hover:underline" href="${htmlEscape(video.spotifyUrl)}">Listen on Spotify</a>`,
  ].filter(Boolean).join(' · ');

  const body = `<main class="max-w-4xl mx-auto p-6">
<nav class="mb-4"><a class="text-sm text-gray-500 hover:underline" href="/">← All episodes</a></nav>
<article>
${hasYt ? `<img src="${thumb(ytId)}" alt="${htmlEscape(video.title)}" width="480" height="360" class="w-full max-w-2xl rounded-xl mb-4" />` : ''}
${video.guestName ? `<p class="text-xs font-bold text-blue-600 uppercase tracking-wide">Guest: ${htmlEscape(video.guestName)}</p>` : ''}
<h1 class="text-3xl font-bold leading-tight my-2">${htmlEscape(video.title)}</h1>
<p class="text-sm text-gray-500 mb-4">${htmlEscape([kind, displayDate(date)].filter(Boolean).join(' · '))}${links ? ` · ${links}` : ''}</p>
${video.headline ? `<p class="text-lg text-gray-700 mb-6">${htmlEscape(video.headline)}</p>` : ''}
${video.fullDescription ? `<section class="mb-6"><h2 class="text-sm font-bold uppercase tracking-wide mb-2">About this episode</h2>\n${paragraphs(video.fullDescription)}\n</section>` : ''}
${transcript ? `<section class="mb-6"><h2 class="text-sm font-bold uppercase tracking-wide mb-2">Transcript</h2>\n${paragraphs(transcript)}\n</section>` : ''}
</article>
<section class="mt-8"><h2 class="text-sm font-bold uppercase tracking-wide mb-2">More from ${htmlEscape(SITE_NAME)}</h2>
<ul>${relatedTo(video, videos).map(episodeListItem).join('\n')}</ul>
</section>
</main>`;

  return setRoot(setHead(template, {
    title: `${video.title} | ${SITE_NAME}`,
    description,
    url,
    image: hasYt ? thumb(ytId) : '',
    type: 'video.other',
    extra: ld,
  }), body);
};

const renderNotFound = (template) => setRoot(setHead(template, {
  title: `Page not found | ${SITE_NAME}`,
  description: 'This page does not exist. Browse all episodes of The Hire Ground Podcast.',
  url: `https://${CANONICAL_HOST}/`,
  type: 'website',
  robots: 'noindex',
}), `<main class="max-w-4xl mx-auto p-6"><h1 class="text-2xl font-bold mb-2">Page not found</h1><p><a class="text-blue-700 hover:underline" href="/">Browse all episodes</a></p></main>`);

// Decide what HTML (and status) a page request gets
const renderPage = async (urlPath, template) => {
  if (urlPath === '/' || urlPath === '/index.html') {
    try { return { status: 200, html: renderHome(template, await getVideos()) }; }
    catch (err) { console.error('Home render failed', err?.message || err); return { status: 200, html: template }; }
  }
  const m = urlPath.match(/^\/episodes\/(?:.*-)?([0-9a-z]{8})\/?$/i);
  if (m) {
    let videos;
    try { videos = await getVideos(); }
    catch (err) { console.error('Episode render failed', err?.message || err); return { status: 200, html: template }; }
    const video = videos.find(v => v.id.toLowerCase().startsWith(m[1].toLowerCase()));
    if (!video) return { status: 404, html: renderNotFound(template) };
    const canonicalPath = episodePath(video);
    if (urlPath !== canonicalPath) return { status: 301, location: canonicalPath }; // old/edited slug
    return { status: 200, html: renderEpisode(template, video, videos) };
  }
  // Anything else isn't a real page: real 404 (the app still loads for visitors)
  return { status: 404, html: renderNotFound(template) };
};

const serveStatic = (req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { res.writeHead(400); return res.end(); }
  let file = path.normalize(path.join(DIST, urlPath));
  if (file !== DIST && !file.startsWith(DIST + path.sep)) { res.writeHead(403); return res.end(); }

  fs.stat(file, (err, stat) => {
    if (!err && stat.isDirectory()) file = path.join(file, 'index.html');
    else if (err) {
      // Missing files (anything with an extension, e.g. /robots.txt typos, old asset names)
      // get a real 404 instead of the homepage, so search engines don't index junk URLs
      if (path.extname(urlPath)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      file = path.join(DIST, 'index.html'); // SPA fallback for page routes
    }

    fs.readFile(file, async (readErr, buf) => {
      if (readErr) { res.writeHead(404); return res.end('Not found'); }
      const ext = path.extname(file).toLowerCase();
      const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
      // Hashed build assets can be cached forever; index.html must always be fresh
      headers['Cache-Control'] = urlPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
      let status = 200;
      let body = buf;
      // Pages (index.html): fill in real content for search engines
      if (file === path.join(DIST, 'index.html')) {
        const page = await renderPage(urlPath, buf.toString('utf8'));
        if (page.location) {
          res.writeHead(page.status, { Location: page.location, 'Cache-Control': 'no-cache' });
          return res.end();
        }
        status = page.status;
        body = Buffer.from(page.html);
      }
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  });
};

http.createServer((req, res) => {
  // Send www. and *.run.app visitors to the official domain (page loads only)
  if ((req.method === 'GET' || req.method === 'HEAD') && shouldRedirectHost(req.headers.host)) {
    res.writeHead(301, { Location: `https://${CANONICAL_HOST}${req.url}` });
    return res.end();
  }
  // Cloud Run forwards the original protocol; send http:// visitors to https://
  if (req.headers['x-forwarded-proto'] === 'http') {
    res.writeHead(301, { Location: `https://${req.headers.host}${req.url}` });
    return res.end();
  }
  if (req.url === '/sitemap.xml' && (req.method === 'GET' || req.method === 'HEAD')) {
    return handleSitemap(req, res);
  }
  if (req.url === '/api/search') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' });
    return handleSearch(req, res);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  serveStatic(req, res);
}).listen(PORT, () => {
  console.log(`Server listening on ${PORT} (Gemini search ${GEMINI_API_KEY ? 'enabled' : 'disabled: GEMINI_API_KEY not set'})`);
});
