// Production server for Cloud Run (replaces nginx).
// - Serves the built site from ./dist, with server-rendered pages for search engines and AI agents
// - Markdown versions of every page (".md" URLs or "Accept: text/markdown"), plus /llms.txt
// - POST /api/search: forwards a search to Gemini using the GEMINI_API_KEY env var,
//   so the key stays on the server and is never exposed to visitors.
// No dependencies: uses only Node built-ins (Node 20+). Page wording lives in site-content.mjs.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE, HOST, LINKS, CONTACT_EMAIL, PRIVACY_UPDATED, PRIVACY_SECTIONS, AGENT_GUIDANCE } from './site-content.mjs';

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
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.gif': 'image/gif',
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
const slugify = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');
// Saved slug wins, so retitled episodes keep their address (same as utils/episodes.ts)
const episodeSlug = (v) => slugify(v.slug || '') || slugify(v.title || '') || 'episode';
const episodePath = (v) => `/episodes/${episodeSlug(v)}-${v.id.slice(0, 8)}`;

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
        slug: str('slug'),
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
  // Trust pages and topic landing pages (topicIndex/topicPath are defined further down)
  for (const p of ['/about', '/contact', '/privacy', '/topics']) urls.push(`  <url>\n    <loc>${site}${p}</loc>\n  </url>`);
  for (const t of topicIndex(videos)) {
    const last = t.videos.map(v => v.updateTime).filter(Boolean).sort().pop();
    urls.push(`  <url>\n    <loc>${xmlEscape(site + topicPath(t.name))}</loc>${last ? `\n    <lastmod>${last}</lastmod>` : ''}\n  </url>`);
  }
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


// --- Server-rendered pages for search engines and AI agents ---
// The site is a React app, but Google and AI agents should not have to run JavaScript.
// "/" and "/episodes/<slug>-<id8>" are filled in with real content, then React takes over.
// "/about", "/contact", "/privacy" and "/topics/..." are plain server-rendered pages (no React).
// Every page also has a Markdown version: add ".md" to the URL, or send "Accept: text/markdown".
const SITE_NAME = SITE.name;
const SERIES_NAME = SITE.seriesName;
const SITE_URL = `https://${CANONICAL_HOST}`;
const abs = (p) => (/^https?:/.test(p) ? p : SITE_URL + p);

const htmlEscape = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// JSON-LD inside <script>: escape "<" so text can never close the script tag
const jsonLd = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;
const plain = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => { const t = plain(s); return t.length > n ? `${t.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : t; };
const paragraphs = (text) => String(text || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => `<p>${htmlEscape(l)}</p>`).join('\n');
// Old entries hold placeholders like "Not Available" instead of a transcript
const realTranscript = (t) => (String(t || '').trim().length > 20 ? String(t).trim() : '');
// Markdown: keep link text from breaking the [text](url) syntax
const mdText = (s) => plain(s).replace(/([\[\]])/g, '\\$1');
const mdLink = (text, url) => `[${mdText(text)}](${abs(url)})`;

const episodeDate = (v) => isoDate(v.publishedAt) || (v.createdAt ? isoDate(Number(v.createdAt)) : null) || v.updateTime || null;
const displayDate = (iso) => iso ? new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '';
const thumb = (ytId) => `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
const byNewest = (a, b) => String(episodeDate(b) || '').localeCompare(String(episodeDate(a) || ''));
const kindOf = (v) => (v.isShort === 'Y' ? 'Short' : 'Episode');
const showLinks = () => [LINKS.youtube, LINKS.spotify, LINKS.apple, LINKS.linkedinPage].filter(Boolean);

// --- Topics: landing pages for keyword clusters (/topics/<slug>) ---
const MIN_TOPIC_EPISODES = 3; // thinner topics stay as tags, not pages
const topicPath = (name) => `/topics/${slugify(name)}`;
// "Finding A Job" -> "finding a job", but keep acronyms: "AI" stays "AI"
const inSentence = (name) => String(name).split(' ').map(w => (w.length > 1 && w === w.toUpperCase() ? w : w.toLowerCase())).join(' ');
const topicIndex = (videos) => {
  const map = new Map();
  for (const v of videos) {
    for (const t of new Set(v.topics || [])) {
      const slug = slugify(t);
      if (!slug) continue;
      if (!map.has(slug)) map.set(slug, { slug, name: t, videos: [] });
      map.get(slug).videos.push(v);
    }
  }
  return [...map.values()]
    .filter(t => t.videos.length >= MIN_TOPIC_EPISODES)
    .map(t => ({ ...t, videos: t.videos.sort(byNewest) }))
    .sort((a, b) => b.videos.length - a.videos.length || a.name.localeCompare(b.name));
};

// --- Structured data shared by every page ---
const ID = { site: `${SITE_URL}/#website`, podcast: `${SITE_URL}/#podcast`, host: `${SITE_URL}/#host`, org: `${SITE_URL}/#organization` };
const siteGraph = () => ({
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'PodcastSeries', '@id': ID.podcast, name: SERIES_NAME, alternateName: SITE_NAME,
      url: `${SITE_URL}/`, description: SITE.positioning, inLanguage: 'en',
      image: abs(SITE.shareImage), author: { '@id': ID.host }, publisher: { '@id': ID.org },
      ...(showLinks().length ? { sameAs: showLinks() } : {}),
    },
    {
      '@type': 'Person', '@id': ID.host, name: HOST.name, url: `${SITE_URL}/about`,
      description: HOST.description, jobTitle: 'Podcast host',
      sameAs: [HOST.linkedin].filter(Boolean),
    },
    {
      '@type': 'Organization', '@id': ID.org, name: SITE_NAME, alternateName: SERIES_NAME,
      url: `${SITE_URL}/`, logo: abs(SITE.logo), founder: { '@id': ID.host },
      ...(showLinks().length ? { sameAs: showLinks() } : {}),
      ...(CONTACT_EMAIL ? { email: CONTACT_EMAIL } : {}),
    },
    { '@type': 'WebSite', '@id': ID.site, name: SITE_NAME, alternateName: SERIES_NAME, url: `${SITE_URL}/`, publisher: { '@id': ID.org } },
  ],
});
const breadcrumbs = (items) => ({
  '@context': 'https://schema.org', '@type': 'BreadcrumbList',
  itemListElement: items.map(([name, url], i) => ({ '@type': 'ListItem', position: i + 1, name, item: abs(url) })),
});

// --- HTML helpers ---
// Replace (or add) head tags in the index.html template
const setHead = (html, { title, description, url, image, type, extra = '', robots, markdownUrl }) => {
  const meta = (attr, key, value) => {
    const re = new RegExp(`<meta ${attr}="${key}" content="[^"]*"\\s*/?>`);
    const tag = `<meta ${attr}="${key}" content="${htmlEscape(value)}" />`;
    html = re.test(html) ? html.replace(re, tag) : html.replace('</head>', `    ${tag}\n  </head>`);
  };
  if (title) {
    html = html.replace(/<title>[^<]*<\/title>/, `<title>${htmlEscape(title)}</title>`);
    meta('property', 'og:title', title);
    meta('name', 'twitter:title', title);
  }
  if (url) {
    html = html.replace(/<link rel="canonical" href="[^"]*"\s*\/?>/, `<link rel="canonical" href="${htmlEscape(url)}" />`);
    meta('property', 'og:url', url);
  }
  if (description) {
    meta('name', 'description', description);
    meta('property', 'og:description', description);
    meta('name', 'twitter:description', description);
  }
  if (type) meta('property', 'og:type', type);
  if (image) {
    meta('property', 'og:image', image);
    meta('name', 'twitter:image', image);
    meta('name', 'twitter:card', 'summary_large_image');
  }
  if (robots) meta('name', 'robots', robots);
  if (markdownUrl) {
    const link = `<link rel="alternate" type="text/markdown" href="${htmlEscape(markdownUrl)}" />`;
    const re = /<link rel="alternate" type="text\/markdown" href="[^"]*"\s*\/?>/;
    html = re.test(html) ? html.replace(re, link) : html.replace('</head>', `    ${link}\n  </head>`);
  }
  if (extra) html = html.replace('</head>', `    ${extra}\n  </head>`);
  return html;
};

// Site-wide structured data replaces the static block in index.html, so it always matches site-content.mjs
const withSiteGraph = (html) => {
  const re = /<script type="application\/ld\+json">[\s\S]*?<\/script>/;
  return re.test(html) ? html.replace(re, jsonLd(siteGraph())) : html.replace('</head>', `    ${jsonLd(siteGraph())}\n  </head>`);
};
const setRoot = (html, inner) => html.replace(/<div id="root">\s*<\/div>/, `<div id="root">\n${inner}\n</div>`);
// Plain server pages don't load the React app (it only knows the directory and episode pages)
const withoutApp = (html) => html
  .replace(/<script type="module"[^>]*>\s*<\/script>/g, '')
  .replace(/<link rel="modulepreload"[^>]*>/g, '');

const footerNav = () => `<footer class="max-w-4xl mx-auto px-6 py-8 mt-8 border-t border-gray-200 text-sm text-gray-500">
<nav aria-label="Site"><a class="hover:underline" href="/">All episodes</a> · <a class="hover:underline" href="/topics">Topics</a> · <a class="hover:underline" href="/about">About</a> · <a class="hover:underline" href="/contact">Contact</a> · <a class="hover:underline" href="/privacy">Privacy</a></nav>
<p class="mt-2">© ${new Date().getUTCFullYear()} ${htmlEscape(SERIES_NAME)}</p>
</footer>`;

const page = (inner) => `<main class="max-w-4xl mx-auto p-6">\n${inner}\n</main>\n${footerNav()}`;

const episodeListItem = (v) => {
  const date = displayDate(episodeDate(v));
  const meta = [kindOf(v), v.guestName, date].filter(Boolean).join(' · ');
  return `<li class="py-2"><a class="font-semibold text-blue-700 hover:underline" href="${htmlEscape(episodePath(v))}">${htmlEscape(v.title)}</a><div class="text-sm text-gray-500">${htmlEscape(meta)}</div></li>`;
};
const episodeMdItem = (v) => {
  const meta = [kindOf(v), v.guestName, displayDate(episodeDate(v))].filter(Boolean).join(', ');
  const summary = v.headline ? `: ${clip(v.headline, 200)}` : '';
  return `- ${mdLink(v.title, episodePath(v) + '.md')} (${meta})${summary}`;
};
const mdFooter = () => `---
${SERIES_NAME} · ${mdLink('All episodes', '/index.md')} · ${mdLink('Topics', '/topics.md')} · ${mdLink('About', '/about.md')} · ${mdLink('Contact', '/contact.md')} · ${mdLink('Guide for AI agents', '/llms.txt')}
`;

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

// ---------- Pages ----------
// Each returns { status, html(template), md() } so one route serves both formats.

const homePage = (videos) => {
  const sorted = [...videos].sort(byNewest);
  const full = sorted.filter(v => v.isShort !== 'Y');
  const shorts = sorted.filter(v => v.isShort === 'Y');
  const topics = topicIndex(videos);
  return {
    status: 200,
    url: `${SITE_URL}/`,
    html: (template) => {
      const body = page(`<h1 class="text-3xl font-bold mb-3">${htmlEscape(SERIES_NAME)}</h1>
<p class="text-gray-700 mb-4">${htmlEscape(SITE.positioning.replace(`${SERIES_NAME}: `, ''))} Browse every episode and Short below.</p>
<p class="text-gray-700 mb-6">Hosted by <a class="text-blue-700 hover:underline" href="/about">${htmlEscape(HOST.name)}</a>.</p>
${topics.length ? `<h2 class="text-xl font-bold mt-6 mb-2">Browse by topic</h2>\n<ul class="flex flex-wrap gap-2">${topics.map(t => `<li><a class="text-blue-700 hover:underline" href="${topicPath(t.name)}">${htmlEscape(t.name)}</a> (${t.videos.length})</li>`).join('\n')}</ul>` : ''}
<h2 class="text-xl font-bold mt-6 mb-2">Full episodes (${full.length})</h2>
<ul>${full.map(episodeListItem).join('\n')}</ul>
<h2 class="text-xl font-bold mt-6 mb-2">Shorts (${shorts.length})</h2>
<ul>${shorts.map(episodeListItem).join('\n')}</ul>`);
      const list = jsonLd({
        '@context': 'https://schema.org', '@type': 'ItemList', name: `${SITE_NAME} episodes`,
        itemListElement: sorted.map((v, i) => ({ '@type': 'ListItem', position: i + 1, url: SITE_URL + episodePath(v), name: v.title })),
      });
      // Title/description already set in index.html
      return setRoot(setHead(template, { image: abs(SITE.shareImage), markdownUrl: `${SITE_URL}/index.md`, extra: list }), body);
    },
    md: () => `# ${SERIES_NAME}

> ${SITE.positioning}

Hosted by ${mdLink(HOST.name, '/about.md')}. Every episode page has a summary, the full description and links to watch or listen; some also have a full transcript.
${showLinks().length ? `\nWatch or listen: ${showLinks().join(' · ')}\n` : ''}
${topics.length ? `## Topics\n\n${topics.map(t => `- ${mdLink(t.name, topicPath(t.name) + '.md')} (${t.videos.length})`).join('\n')}\n` : ''}
## Full episodes (${full.length})

${full.map(episodeMdItem).join('\n')}

## Shorts (${shorts.length})

${shorts.map(episodeMdItem).join('\n')}

${mdFooter()}`,
  };
};

const episodePage = (video, videos) => {
  const url = SITE_URL + episodePath(video);
  const ytId = cleanYouTubeId(video.youtubeId);
  const hasYt = /^[A-Za-z0-9_-]{11}$/.test(ytId);
  const date = episodeDate(video);
  const description = clip(video.headline || video.fullDescription || video.title, 155);
  const transcript = realTranscript(video.transcript);
  const kind = kindOf(video);
  const watchUrl = hasYt ? `https://www.youtube.com/watch?v=${ytId}` : '';
  const topicsWithPages = new Set(topicIndex(videos).map(t => t.slug));
  const topics = [...new Set(video.topics || [])].filter(t => topicsWithPages.has(slugify(t)));
  const related = relatedTo(video, videos);
  const firstTopic = topics[0];

  return {
    status: 200,
    url,
    html: (template) => {
      const videoObject = hasYt ? {
        '@type': 'VideoObject',
        name: video.title,
        description: clip(video.fullDescription || video.headline || video.title, 2000),
        thumbnailUrl: [thumb(ytId)],
        uploadDate: date || undefined,
        embedUrl: `https://www.youtube.com/embed/${ytId}`,
        url: watchUrl,
      } : undefined;
      const guest = video.guestName ? {
        '@type': 'Person', name: video.guestName,
        description: `Guest on ${SERIES_NAME}${(video.guestProfiles || []).length ? ` (${video.guestProfiles.slice(0, 4).join(', ')})` : ''}.`,
      } : undefined;
      const ld = jsonLd({
        '@context': 'https://schema.org',
        '@type': 'PodcastEpisode',
        '@id': `${url}#episode`,
        url,
        name: video.title,
        description: clip(video.fullDescription || video.headline || video.title, 2000),
        datePublished: date || undefined,
        inLanguage: 'en',
        partOfSeries: { '@type': 'PodcastSeries', '@id': ID.podcast, name: SERIES_NAME, url: `${SITE_URL}/` },
        publisher: { '@id': ID.org },
        ...(guest ? { actor: guest } : {}),
        ...((video.topics || []).length ? { keywords: video.topics.join(', ') } : {}),
        ...(videoObject ? { associatedMedia: videoObject } : {}),
        ...(transcript ? { transcript: clip(transcript, 5000) } : {}),
      }) + jsonLd(breadcrumbs([
        ['Episodes', '/'],
        ...(firstTopic ? [[firstTopic, topicPath(firstTopic)]] : []),
        [video.title, episodePath(video)],
      ]));

      const links = [
        watchUrl && `<a class="text-red-700 hover:underline" href="${htmlEscape(watchUrl)}">Watch on YouTube</a>`,
        video.spotifyUrl && `<a class="text-green-700 hover:underline" href="${htmlEscape(video.spotifyUrl)}">Listen on Spotify</a>`,
      ].filter(Boolean).join(' · ');

      const body = page(`<nav class="mb-4 text-sm text-gray-500" aria-label="Breadcrumb"><a class="hover:underline" href="/">All episodes</a>${firstTopic ? ` › <a class="hover:underline" href="${topicPath(firstTopic)}">${htmlEscape(firstTopic)}</a>` : ''}</nav>
<article>
${hasYt ? `<img src="${thumb(ytId)}" alt="${htmlEscape(video.title)}" width="480" height="360" class="w-full max-w-2xl rounded-xl mb-4" />` : ''}
${video.guestName ? `<p class="text-xs font-bold text-blue-600 uppercase tracking-wide">Guest: ${htmlEscape(video.guestName)}</p>` : ''}
<h1 class="text-3xl font-bold leading-tight my-2">${htmlEscape(video.title)}</h1>
<p class="text-sm text-gray-500 mb-4">${htmlEscape([kind, displayDate(date), `Hosted by ${HOST.name}`].filter(Boolean).join(' · '))}${links ? ` · ${links}` : ''}</p>
${video.headline ? `<p class="text-lg text-gray-700 mb-6">${htmlEscape(video.headline)}</p>` : ''}
${topics.length ? `<p class="text-sm mb-6">Topics: ${topics.map(t => `<a class="text-blue-700 hover:underline" href="${topicPath(t)}">${htmlEscape(t)}</a>`).join(', ')}</p>` : ''}
${video.fullDescription ? `<section class="mb-6"><h2 class="text-sm font-bold uppercase tracking-wide mb-2">About this episode</h2>\n${paragraphs(video.fullDescription)}\n</section>` : ''}
${transcript ? `<section class="mb-6"><h2 class="text-sm font-bold uppercase tracking-wide mb-2">Transcript</h2>\n${paragraphs(transcript)}\n</section>` : ''}
</article>
<section class="mt-8"><h2 class="text-sm font-bold uppercase tracking-wide mb-2">More from ${htmlEscape(SITE_NAME)}</h2>
<ul>${related.map(episodeListItem).join('\n')}</ul>
</section>`);

      return setRoot(setHead(template, {
        title: `${video.title} | ${SITE_NAME}`,
        description,
        url,
        image: hasYt ? thumb(ytId) : abs(SITE.shareImage),
        type: 'video.other',
        markdownUrl: `${url}.md`,
        extra: ld,
      }), body);
    },
    md: () => `# ${plain(video.title)}

${[
  `${kind} of ${SERIES_NAME}`, video.guestName && `Guest: ${plain(video.guestName)}`, `Host: ${HOST.name}`,
  displayDate(date) && `Published: ${displayDate(date)}`,
  watchUrl && `Watch on YouTube: ${watchUrl}`, video.spotifyUrl && `Listen on Spotify: ${video.spotifyUrl}`, `Web page: ${url}`,
  topics.length && `Topics: ${topics.map(t => mdLink(t, topicPath(t) + '.md')).join(', ')}`,
].filter(Boolean).join('  \n')}

${video.headline ? `> ${plain(video.headline)}\n` : ''}
${video.fullDescription ? `## About this episode\n\n${String(video.fullDescription).split('\n').map(l => l.trim()).filter(Boolean).join('\n\n')}\n` : ''}
${transcript ? `## Transcript\n\n${transcript.split('\n').map(l => l.trim()).filter(Boolean).join('\n\n')}\n` : ''}
${related.length ? `## Related\n\n${related.map(episodeMdItem).join('\n')}\n` : ''}
${AGENT_GUIDANCE.citation}

${mdFooter()}`,
  };
};

const topicsPage = (videos) => {
  const topics = topicIndex(videos);
  const url = `${SITE_URL}/topics`;
  const title = `Career Advice Topics | ${SITE_NAME}`;
  const description = clip(`Browse ${SITE_NAME} by topic: ${topics.slice(0, 8).map(t => inSentence(t.name)).join(', ')} and more, from hiring managers in tech, data and fintech.`, 155);
  return {
    status: 200, url,
    html: (template) => withoutApp(setRoot(setHead(template, {
      title, description, url, type: 'website', image: abs(SITE.shareImage), markdownUrl: `${url}.md`,
      extra: jsonLd(breadcrumbs([['Episodes', '/'], ['Topics', '/topics']])),
    }), page(`<nav class="mb-4 text-sm text-gray-500"><a class="hover:underline" href="/">All episodes</a></nav>
<h1 class="text-3xl font-bold mb-3">Browse episodes by topic</h1>
<p class="text-gray-700 mb-6">Every topic below collects the full episodes and Shorts where hiring managers and tech leaders talk about it.</p>
<ul>${topics.map(t => `<li class="py-2"><a class="font-semibold text-blue-700 hover:underline" href="${topicPath(t.name)}">${htmlEscape(t.name)}</a> <span class="text-sm text-gray-500">(${t.videos.length} episodes and Shorts)</span></li>`).join('\n')}</ul>`))),
    md: () => `# Browse ${SITE_NAME} by topic

${topics.map(t => `- ${mdLink(t.name, topicPath(t.name) + '.md')} (${t.videos.length})`).join('\n')}

${mdFooter()}`,
  };
};

const topicPage = (topic) => {
  const url = SITE_URL + topicPath(topic.name);
  const full = topic.videos.filter(v => v.isShort !== 'Y');
  const shorts = topic.videos.filter(v => v.isShort === 'Y');
  const guests = [...new Set(topic.videos.map(v => v.guestName).filter(Boolean))];
  const intro = `${topic.videos.length} episodes and Shorts from ${SITE_NAME} about ${inSentence(topic.name)}${guests.length ? `, with ${guests.slice(0, 5).join(', ')}${guests.length > 5 ? ' and others' : ''}` : ''}. Hiring managers and tech leaders share what really works, in their own words.`;
  const title = `${topic.name}: Advice From Hiring Managers | ${SITE_NAME}`;
  return {
    status: 200, url,
    html: (template) => withoutApp(setRoot(setHead(template, {
      title, description: clip(intro, 155), url, type: 'website', image: abs(SITE.shareImage), markdownUrl: `${url}.md`,
      extra: jsonLd({
        '@context': 'https://schema.org', '@type': 'CollectionPage', '@id': `${url}#page`, name: title, url,
        description: clip(intro, 300), isPartOf: { '@id': ID.site }, about: topic.name,
        mainEntity: {
          '@type': 'ItemList',
          itemListElement: topic.videos.map((v, i) => ({ '@type': 'ListItem', position: i + 1, url: SITE_URL + episodePath(v), name: v.title })),
        },
      }) + jsonLd(breadcrumbs([['Episodes', '/'], ['Topics', '/topics'], [topic.name, topicPath(topic.name)]])),
    }), page(`<nav class="mb-4 text-sm text-gray-500" aria-label="Breadcrumb"><a class="hover:underline" href="/">All episodes</a> › <a class="hover:underline" href="/topics">Topics</a></nav>
<h1 class="text-3xl font-bold mb-3">${htmlEscape(topic.name)}: advice from hiring managers</h1>
<p class="text-gray-700 mb-6">${htmlEscape(intro)}</p>
${full.length ? `<h2 class="text-xl font-bold mt-6 mb-2">Full episodes (${full.length})</h2>\n<ul>${full.map(episodeListItem).join('\n')}</ul>` : ''}
${shorts.length ? `<h2 class="text-xl font-bold mt-6 mb-2">Shorts (${shorts.length})</h2>\n<ul>${shorts.map(episodeListItem).join('\n')}</ul>` : ''}`))),
    md: () => `# ${topic.name}: advice from hiring managers

${intro}

${full.length ? `## Full episodes (${full.length})\n\n${full.map(episodeMdItem).join('\n')}\n` : ''}
${shorts.length ? `## Shorts (${shorts.length})\n\n${shorts.map(episodeMdItem).join('\n')}\n` : ''}
${mdFooter()}`,
  };
};

const aboutPage = () => {
  const url = `${SITE_URL}/about`;
  const title = `About ${HOST.name} | ${SITE_NAME}`;
  return {
    status: 200, url,
    html: (template) => withoutApp(setRoot(setHead(template, {
      title, description: clip(HOST.description, 155), url, type: 'profile', image: abs(SITE.shareImage), markdownUrl: `${url}.md`,
      extra: jsonLd({ '@context': 'https://schema.org', '@type': 'AboutPage', '@id': `${url}#page`, url, name: title, isPartOf: { '@id': ID.site }, mainEntity: { '@id': ID.host }, about: { '@id': ID.podcast } }),
    }), page(`<nav class="mb-4 text-sm text-gray-500"><a class="hover:underline" href="/">All episodes</a></nav>
<h1 class="text-3xl font-bold mb-3">About ${htmlEscape(SERIES_NAME)}</h1>
<p class="text-lg text-gray-700 mb-6">${htmlEscape(SITE.positioning.replace(`${SERIES_NAME}: `, ''))}</p>
<h2 class="text-xl font-bold mt-6 mb-2">About the host, ${htmlEscape(HOST.name)}</h2>
${HOST.bio.map(p => `<p class="mb-3">${htmlEscape(p)}</p>`).join('\n')}
<p class="mb-3"><a class="text-blue-700 hover:underline" href="${htmlEscape(HOST.linkedin)}">Connect with ${htmlEscape(HOST.name)} on LinkedIn</a></p>
${showLinks().length ? `<h2 class="text-xl font-bold mt-6 mb-2">Where to watch and listen</h2>\n<ul>${showLinks().map(l => `<li><a class="text-blue-700 hover:underline" href="${htmlEscape(l)}">${htmlEscape(l.replace(/^https?:\/\/(www\.)?/, ''))}</a></li>`).join('')}</ul>` : ''}
<p class="text-sm text-gray-500 mt-6">Views expressed are personal opinions of the guests and host and do not represent those of their employers, past or present.</p>`))),
    md: () => `# About ${SERIES_NAME}

> ${SITE.positioning}

## About the host, ${HOST.name}

${HOST.bio.join('\n\n')}

LinkedIn: ${HOST.linkedin}
${showLinks().length ? `\n## Where to watch and listen\n\n${showLinks().map(l => `- ${l}`).join('\n')}\n` : ''}
Views expressed are personal opinions of the guests and host and do not represent those of their employers, past or present.

${mdFooter()}`,
  };
};

const contactPage = () => {
  const url = `${SITE_URL}/contact`;
  const title = `Contact | ${SITE_NAME}`;
  const ways = [
    CONTACT_EMAIL && ['Email', `mailto:${CONTACT_EMAIL}`, CONTACT_EMAIL],
    ['LinkedIn', HOST.linkedin, `Message ${HOST.name} on LinkedIn`],
    LINKS.youtube && ['YouTube', LINKS.youtube, 'Comment on any episode on YouTube'],
  ].filter(Boolean);
  return {
    status: 200, url,
    html: (template) => withoutApp(setRoot(setHead(template, {
      title, description: `How to contact ${SERIES_NAME}: guest pitches, listener questions and partnership enquiries.`, url, type: 'website', image: abs(SITE.shareImage), markdownUrl: `${url}.md`,
      extra: jsonLd({ '@context': 'https://schema.org', '@type': 'ContactPage', '@id': `${url}#page`, url, name: title, isPartOf: { '@id': ID.site }, about: { '@id': ID.org } }),
    }), page(`<nav class="mb-4 text-sm text-gray-500"><a class="hover:underline" href="/">All episodes</a></nav>
<h1 class="text-3xl font-bold mb-3">Contact ${htmlEscape(SITE_NAME)}</h1>
<p class="text-gray-700 mb-6">Want to be a guest, suggest a topic, or ask a question for a future episode? We read everything.</p>
<ul class="mb-6">${ways.map(([label, href, text]) => `<li class="py-1"><strong>${htmlEscape(label)}:</strong> <a class="text-blue-700 hover:underline" href="${htmlEscape(href)}">${htmlEscape(text)}</a></li>`).join('\n')}</ul>
<h2 class="text-xl font-bold mt-6 mb-2">Pitching yourself as a guest</h2>
<p>We talk with hiring managers, recruiters and senior leaders in tech, data, fintech and consulting about their best and worst hiring stories. Tell us your role, the hiring story you would share, and the one piece of advice you wish every candidate knew.</p>`))),
    md: () => `# Contact ${SITE_NAME}

Want to be a guest, suggest a topic, or ask a question for a future episode?

${ways.map(([label, href, text]) => `- ${label}: ${href.startsWith('mailto:') ? CONTACT_EMAIL : `${text}: ${href}`}`).join('\n')}

## Pitching yourself as a guest

We talk with hiring managers, recruiters and senior leaders in tech, data, fintech and consulting about their best and worst hiring stories. Tell us your role, the hiring story you would share, and the one piece of advice you wish every candidate knew.

${mdFooter()}`,
  };
};

const privacyPage = () => {
  const url = `${SITE_URL}/privacy`;
  const title = `Privacy Policy | ${SITE_NAME}`;
  return {
    status: 200, url,
    html: (template) => withoutApp(setRoot(setHead(template, {
      title, description: `How ${SITE_NAME} website handles visitor data: analytics, search logs and AI search.`, url, type: 'website', markdownUrl: `${url}.md`,
      extra: jsonLd({ '@context': 'https://schema.org', '@type': 'WebPage', '@id': `${url}#page`, url, name: title, isPartOf: { '@id': ID.site } }),
    }), page(`<nav class="mb-4 text-sm text-gray-500"><a class="hover:underline" href="/">All episodes</a></nav>
<h1 class="text-3xl font-bold mb-2">Privacy policy</h1>
<p class="text-sm text-gray-500 mb-6">Last updated ${htmlEscape(PRIVACY_UPDATED)}</p>
${PRIVACY_SECTIONS.map(([h, ps]) => `<h2 class="text-xl font-bold mt-6 mb-2">${htmlEscape(h)}</h2>\n${ps.map(p => `<p class="mb-3">${htmlEscape(p)}</p>`).join('\n')}`).join('\n')}
<p class="mt-6"><a class="text-blue-700 hover:underline" href="/contact">Contact us</a></p>`))),
    md: () => `# Privacy policy

Last updated ${PRIVACY_UPDATED}

${PRIVACY_SECTIONS.map(([h, ps]) => `## ${h}\n\n${ps.join('\n\n')}`).join('\n\n')}

${mdFooter()}`,
  };
};

const notFoundPage = () => ({
  status: 404,
  url: `${SITE_URL}/`,
  html: (template) => setRoot(setHead(template, {
    title: `Page not found | ${SITE_NAME}`,
    description: `This page does not exist. Browse all episodes of ${SITE_NAME}.`,
    url: `${SITE_URL}/`,
    type: 'website',
    robots: 'noindex',
  }), page(`<h1 class="text-2xl font-bold mb-2">Page not found</h1>
<p class="mb-2">That page doesn't exist, or the episode has moved.</p>
<ul class="list-disc pl-6"><li><a class="text-blue-700 hover:underline" href="/">Browse all episodes</a></li><li><a class="text-blue-700 hover:underline" href="/topics">Browse by topic</a></li><li><a class="text-blue-700 hover:underline" href="/sitemap.xml">Sitemap</a></li></ul>`)),
  md: () => notFoundMd(),
});
const notFoundMd = () => `# Page not found

That page doesn't exist on ${SITE_NAME}, or the episode has moved.

- Browse all episodes: ${SITE_URL}/index.md
- Browse by topic: ${SITE_URL}/topics.md
- Sitemap: ${SITE_URL}/sitemap.xml
- Guide for AI agents: ${SITE_URL}/llms.txt
`;

// --- /llms.txt and /llms-full.txt: a map of the site for AI assistants (llmstxt.org) ---
const buildLlmsTxt = (videos, full = false) => {
  const sorted = [...videos].sort(byNewest);
  const episodes = sorted.filter(v => v.isShort !== 'Y');
  const shorts = sorted.filter(v => v.isShort === 'Y');
  const topics = topicIndex(videos);
  const fullEntry = (v) => `### ${plain(v.title)}

${[`${kindOf(v)}`, v.guestName && `Guest: ${plain(v.guestName)}`, displayDate(episodeDate(v))].filter(Boolean).join(' · ')}
Page: ${SITE_URL}${episodePath(v)} (Markdown version: ${SITE_URL}${episodePath(v)}.md)
${v.headline ? `\n${plain(v.headline)}\n` : ''}${v.fullDescription && v.fullDescription !== v.headline ? `\n${String(v.fullDescription).split('\n').map(l => l.trim()).filter(Boolean).join('\n\n')}\n` : ''}`;

  return `# ${SERIES_NAME}

> ${SITE.positioning}

${SITE_NAME} is a video and audio podcast hosted by ${HOST.name}. Each full episode is an unscripted conversation with a senior hiring manager, recruiter or tech leader; Shorts are one-to-three-minute clips with a single piece of advice. Every episode page on this site has a summary and the full episode description; some also have a full transcript.

## When to use this site

${AGENT_GUIDANCE.whenToUse.map(l => `- ${l}`).join('\n')}

## Not for

${AGENT_GUIDANCE.notFor.map(l => `- ${l}`).join('\n')}

## How to read this site

- Every page has a Markdown version: add \`.md\` to the URL (for example ${SITE_URL}/index.md) or request it with \`Accept: text/markdown\`.
- ${full ? 'Short index' : 'Every episode with its full description'}: ${SITE_URL}/${full ? 'llms.txt' : 'llms-full.txt'}
- Sitemap: ${SITE_URL}/sitemap.xml
- ${AGENT_GUIDANCE.citation}

## Key pages

- ${mdLink('About the show and host', '/about.md')}
- ${mdLink('Contact and guest pitches', '/contact.md')}
- ${mdLink('All topics', '/topics.md')}
${showLinks().map(l => `- ${l}`).join('\n')}

## Topics

${topics.map(t => `- ${mdLink(t.name, topicPath(t.name) + '.md')}: ${t.videos.length} episodes and Shorts`).join('\n')}

## Full episodes

${full ? episodes.map(fullEntry).join('\n') : episodes.map(episodeMdItem).join('\n')}

## Shorts

${full ? shorts.map(fullEntry).join('\n') : shorts.map(episodeMdItem).join('\n')}

## Optional

- ${mdLink('Privacy policy', '/privacy.md')}
`;
};

// ---------- Routing ----------
// Returns { status, location } for redirects, or a page object { status, html(), md() }.
const STATIC_PAGES = { '/about': aboutPage, '/contact': contactPage, '/privacy': privacyPage };

const routePage = async (urlPath) => {
  const p = urlPath.replace(/\/+$/, '') || '/';
  if (p === '/' || p === '/index.html' || p === '/index') return homePage(await getVideos());
  if (STATIC_PAGES[p]) return STATIC_PAGES[p]();
  if (p === '/topics') return topicsPage(await getVideos());
  const t = p.match(/^\/topics\/([a-z0-9-]+)$/i);
  if (t) {
    const topics = topicIndex(await getVideos());
    const topic = topics.find(x => x.slug === t[1].toLowerCase());
    if (!topic) return notFoundPage();
    if (urlPath !== topicPath(topic.name)) return { status: 301, location: topicPath(topic.name) };
    return topicPage(topic);
  }
  const m = p.match(/^\/episodes\/(?:.*-)?([0-9a-z]{8})$/i);
  if (m) {
    const videos = await getVideos();
    const video = videos.find(v => v.id.toLowerCase().startsWith(m[1].toLowerCase()));
    if (!video) return notFoundPage();
    const canonicalPath = episodePath(video);
    if (urlPath !== canonicalPath) return { status: 301, location: canonicalPath }; // old/edited slug
    return episodePage(video, videos);
  }
  return notFoundPage();
};

// Does the client prefer Markdown over HTML? (agents send "Accept: text/markdown")
const qOf = (accept, type) => {
  let best = -1;
  for (const part of accept.split(',')) {
    const [t, ...params] = part.trim().toLowerCase().split(';');
    if (t !== type) continue;
    const q = params.map(s => s.trim()).find(s => s.startsWith('q='));
    best = Math.max(best, q ? Number(q.slice(2)) || 0 : 1);
  }
  return best;
};
const wantsMarkdown = (req) => {
  const accept = String(req.headers.accept || '');
  const md = qOf(accept, 'text/markdown');
  return md > 0 && md >= qOf(accept, 'text/html');
};

const readTemplate = () => fs.promises.readFile(path.join(DIST, 'index.html'), 'utf8');

const send = (req, res, status, headers, body) => {
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
};

// Serve a page as HTML or Markdown. asMarkdownFile: request came in as "<path>.md".
const handlePage = async (req, res, urlPath, asMarkdownFile = false) => {
  const markdown = asMarkdownFile || wantsMarkdown(req);
  let result;
  try {
    result = await routePage(urlPath);
  } catch (err) {
    console.error('Page render failed', err?.message || err);
    if (markdown) return send(req, res, 503, { 'Content-Type': 'text/markdown; charset=utf-8', 'Retry-After': '30', Vary: 'Accept' }, `# Temporarily unavailable\n\nThe episode list could not be loaded. Please try again shortly: ${SITE_URL}/\n`);
    // Visitors still get the app, which loads episodes itself
    return send(req, res, 200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache', Vary: 'Accept' }, await readTemplate());
  }

  if (result.location) {
    return send(req, res, result.status, { Location: result.location + (asMarkdownFile ? '.md' : ''), 'Cache-Control': 'no-cache', Vary: 'Accept' }, '');
  }

  if (markdown) {
    const headers = { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-cache', Vary: 'Accept' };
    if (asMarkdownFile) {
      // The .md copy is for agents; search engines should index the HTML page
      headers['X-Robots-Tag'] = 'noindex';
      if (result.status === 200) headers.Link = `<${result.url}>; rel="canonical"`;
    }
    return send(req, res, result.status, headers, result.md());
  }

  const headers = { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache', Vary: 'Accept' };
  if (result.status === 200) headers.Link = `<${result.url === `${SITE_URL}/` ? `${SITE_URL}/index.md` : `${result.url}.md`}>; rel="alternate"; type="text/markdown"`;
  return send(req, res, result.status, headers, result.html(withSiteGraph(await readTemplate())));
};

const handleLlms = async (req, res, full) => {
  let body;
  try { body = buildLlmsTxt(await getVideos(), full); }
  catch (err) {
    console.error('llms.txt build failed', err?.message || err);
    return send(req, res, 503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30' }, `# ${SERIES_NAME}\n\n> ${SITE.positioning}\n\nThe episode list is temporarily unavailable. Try ${SITE_URL}/ shortly.\n`);
  }
  return send(req, res, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }, body);
};

const NOT_FOUND_TEXT = `Not found.\n\nBrowse all episodes: ${SITE_URL}/\nSitemap: ${SITE_URL}/sitemap.xml\nGuide for AI agents: ${SITE_URL}/llms.txt\n`;

const serveStatic = (req, res, urlPath) => {
  let file = path.normalize(path.join(DIST, urlPath));
  if (file !== DIST && !file.startsWith(DIST + path.sep)) { res.writeHead(403); return res.end(); }

  fs.stat(file, (err, stat) => {
    // Missing files get a real 404 (not the homepage), so search engines don't index junk URLs
    if (err || !stat.isFile()) {
      if (wantsMarkdown(req)) return send(req, res, 404, { 'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept' }, notFoundMd());
      return send(req, res, 404, { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Accept' }, NOT_FOUND_TEXT);
    }
    fs.readFile(file, (readErr, buf) => {
      if (readErr) return send(req, res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, NOT_FOUND_TEXT);
      const ext = path.extname(file).toLowerCase();
      // Hashed build assets can be cached forever; everything else must revalidate
      const cache = urlPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
      send(req, res, 200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache }, buf);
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
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { res.writeHead(400); return res.end(); }

  if (urlPath === '/api/search') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' });
    return handleSearch(req, res);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }

  if (urlPath === '/sitemap.xml') return handleSitemap(req, res);
  if (urlPath === '/llms.txt') return handleLlms(req, res, false);
  if (urlPath === '/llms-full.txt') return handleLlms(req, res, true);
  // Markdown copies of pages: /index.md, /about.md, /episodes/<slug>.md, /topics/<slug>.md
  if (urlPath.endsWith('.md')) {
    const base = urlPath.slice(0, -3);
    return handlePage(req, res, base === '/index' ? '/' : base, true);
  }
  // Pages have no file extension; files (assets, images, robots.txt) do
  if (urlPath === '/index.html' || !path.extname(urlPath)) return handlePage(req, res, urlPath);
  serveStatic(req, res, urlPath);
}).listen(PORT, () => {
  console.log(`Server listening on ${PORT} (Gemini search ${GEMINI_API_KEY ? 'enabled' : 'disabled: GEMINI_API_KEY not set'})`);
});
