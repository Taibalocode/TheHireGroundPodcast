import { VideoEntry } from '../types';

// --- BACKUP / RESTORE HELPERS ---
// Shared by the admin "Export Videos (CSV)", "Upload (JSON/CSV)" and "Restore from Backup" tools.

// CSV column order. Keep in sync with COLUMN_ALIASES below.
const CSV_COLUMNS = [
  'ID', 'YouTubeID', 'Title', 'Slug', 'Headline', 'FullDescription', 'Description', 'GuestName',
  'GuestProfiles', 'TargetAudience', 'Topics', 'Transcript', 'PublishedDate', 'CreatedAt',
  'IsShort', 'SpotifyUrl',
] as const;

// List fields (profiles, audience, topics) are stored in one cell separated by " | "
const LIST_SEPARATOR = ' | ';

const csvCell = (value: unknown) => {
  const s = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
};

export const videosToCsv = (videos: VideoEntry[]): string => {
  const rows = videos.map(v => [
    v.id, v.youtubeId, v.title, v.slug, v.headline, v.fullDescription, v.description, v.guestName,
    (v.guestProfiles || []).join(LIST_SEPARATOR),
    (v.targetAudience || []).join(LIST_SEPARATOR),
    (v.topics || []).join(LIST_SEPARATOR),
    v.transcript, v.publishedAt, v.createdAt, v.isShort || 'N', v.spotifyUrl,
  ].map(csvCell).join(','));
  // ﻿ so Excel opens the file as UTF-8 (emoji, curly quotes)
  return '﻿' + [CSV_COLUMNS.join(','), ...rows].join('\r\n');
};

// RFC 4180 CSV parser: quoted cells may contain commas, quotes ("") and line breaks
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
};

// Accepted header names (lowercased, letters/digits only) for each field
const COLUMN_ALIASES: Record<string, string[]> = {
  id: ['id'],
  youtubeId: ['youtubeid', 'youtube', 'videoid'],
  title: ['title'],
  slug: ['slug'],
  headline: ['headline'],
  fullDescription: ['fulldescription'],
  description: ['description'],
  guestName: ['guestname', 'guest'],
  guestProfiles: ['guestprofiles', 'guestprofile', 'profiles', 'profile'],
  targetAudience: ['targetaudience', 'audience'],
  topics: ['topics', 'topic'],
  transcript: ['transcript'],
  publishedAt: ['publisheddate', 'publishedat', 'published'],
  createdAt: ['createdat', 'created'],
  isShort: ['isshort', 'short'],
  spotifyUrl: ['spotifyurl', 'spotify'],
};

const splitList = (val: unknown): string[] => {
  if (Array.isArray(val)) return val.map(String).map(s => s.trim()).filter(Boolean);
  const s = String(val ?? '');
  // New exports use " | "; older ones used commas
  return s.split(s.includes('|') ? '|' : ',').map(x => x.trim()).filter(Boolean);
};

const toCreatedAt = (val: unknown): number => {
  if (typeof val === 'number' && isFinite(val)) return val;
  const s = String(val ?? '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  const parsed = Date.parse(s);
  return isNaN(parsed) ? Date.now() : parsed;
};

const pick = (item: any, ...keys: string[]) => {
  for (const k of keys) if (item?.[k] !== undefined && item[k] !== null && item[k] !== '') return item[k];
  return undefined;
};

// Like pick(), but keeps empty strings: used for optional fields so a JSON restore
// reproduces "" vs missing exactly
const pickPresent = (item: any, ...keys: string[]) => {
  for (const k of keys) if (item?.[k] !== undefined && item[k] !== null) return item[k];
  return undefined;
};

const cleanYoutubeId = (input: string) => {
  const m = (input || '').match(/(?:youtu\.be\/|youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?|shorts)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/i);
  return m ? m[1] : (input || '').trim();
};

// Turn any backup record (JSON or CSV row, old or new field names) into a VideoEntry.
// Keeps the original id when present so episode URLs don't change.
export const normalizeVideo = (item: any): VideoEntry | null => {
  const youtubeId = cleanYoutubeId(String(pick(item, 'youtubeId', 'YouTubeID', 'youtubeID', 'videoId', 'videoID') ?? ''));
  // Keep the title exactly as stored (no trimming) so a restore is exact
  const title = String(pick(item, 'title', 'Title') ?? '');
  if (!youtubeId || !title.trim()) return null;
  const fullDescription = String(pick(item, 'fullDescription', 'FullDescription', 'description', 'Description') ?? '');
  const isShortRaw = String(pick(item, 'isShort', 'IsShort', 'is_short', 'Short') ?? '').toUpperCase();
  const video: VideoEntry = {
    id: String(pick(item, 'id', 'ID') ?? '').trim() || crypto.randomUUID(),
    youtubeId,
    title,
    headline: String(pick(item, 'headline', 'Headline') ?? ''),
    fullDescription,
    guestName: String(pick(item, 'guestName', 'GuestName', 'guest', 'Guest') ?? ''),
    guestProfiles: splitList(pick(item, 'guestProfiles', 'GuestProfiles', 'guestProfile', 'GuestProfile') ?? []),
    targetAudience: splitList(pick(item, 'targetAudience', 'TargetAudience', 'audience', 'Audience') ?? []),
    topics: splitList(pick(item, 'topics', 'Topics') ?? []),
    spotifyUrl: String(pick(item, 'spotifyUrl', 'SpotifyUrl', 'spotifyURL', 'SpotifyURL') ?? ''),
    createdAt: toCreatedAt(pick(item, 'createdAt', 'CreatedAt')),
    isShort: isShortRaw === 'Y' ? 'Y' : 'N',
  };
  // Optional fields: only set when the backup has them, so a restore matches the original exactly
  const slug = pickPresent(item, 'slug', 'Slug');
  if (slug !== undefined && String(slug).trim()) video.slug = String(slug).trim();
  const description = pickPresent(item, 'description', 'Description');
  const transcript = pickPresent(item, 'transcript', 'Transcript');
  const publishedAt = pickPresent(item, 'publishedAt', 'PublishedAt', 'PublishedDate');
  if (description !== undefined) video.description = String(description);
  if (transcript !== undefined) video.transcript = String(transcript);
  if (publishedAt !== undefined) video.publishedAt = String(publishedAt);
  return video;
};

export const videosFromJson = (text: string): VideoEntry[] => {
  const json = JSON.parse(text);
  const list = Array.isArray(json) ? json
    : Array.isArray(json.videos) ? json.videos
    : Array.isArray(json.data?.videos) ? json.data.videos
    : Array.isArray(json.items) ? json.items
    : Array.isArray(json.documents) ? json.documents
    : [];
  if (list.length === 0) throw new Error("No videos found. Expected an array of videos or an object with a 'videos' array.");
  const videos = list.map(normalizeVideo).filter(Boolean) as VideoEntry[];
  if (videos.length === 0) throw new Error("No valid videos found. Each video needs at least a title and YouTube ID.");
  return videos;
};

export const videosFromCsv = (text: string): VideoEntry[] => {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('CSV is empty or missing data rows.');
  const headers = rows[0].map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  // Exact header match per field (so "Description" and "FullDescription" don't get mixed up)
  const colIndex: Record<string, number> = {};
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    const idx = headers.findIndex(h => aliases.includes(h));
    if (idx !== -1) colIndex[field] = idx;
  }
  const videos = rows.slice(1).map(row => {
    const item: Record<string, string> = {};
    // Empty cells are treated as "not set" (CSV can't tell empty from missing)
    for (const [field, idx] of Object.entries(colIndex)) if ((row[idx] ?? '') !== '') item[field] = row[idx];
    // An old CSV with only "Description" fills the full description too
    if (!item.fullDescription && item.description) item.fullDescription = item.description;
    return normalizeVideo(item);
  }).filter(Boolean) as VideoEntry[];
  if (videos.length === 0) throw new Error("No valid videos found. Make sure the CSV has 'Title' and 'YouTubeID' columns.");
  return videos;
};

export const videosFromFile = async (file: File): Promise<VideoEntry[]> => {
  const text = await file.text();
  return file.name.toLowerCase().endsWith('.csv') ? videosFromCsv(text) : videosFromJson(text);
};
