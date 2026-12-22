import { VideoEntry } from '../types';

// --- EPISODE PAGES ---
// Each episode gets its own URL: /episodes/<title-slug>-<first 8 chars of id>
// The id suffix keeps links working even if the title is edited later.
// NOTE: server.mjs has a copy of slugify/episodeSlug/episodePath. Keep them identical.

// Every episode (and Short) opens its own page when clicked.
export const hasEpisodePage = (video: VideoEntry) => Boolean(video.id);

const slugify = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');

// The readable part of the address. Uses the saved slug when the episode has one, so
// editing the title later never changes the URL (Google keeps its indexing progress).
// Episodes without a saved slug fall back to the title until an admin saves one.
export const episodeSlug = (video: Pick<VideoEntry, 'title' | 'slug'>) =>
  slugify(video.slug || '') || slugify(video.title || '') || 'episode';

export const episodePath = (video: VideoEntry) =>
  `/episodes/${episodeSlug(video)}-${video.id.slice(0, 8)}`;

// Returns the id prefix from an /episodes/... path, or null if it isn't an episode URL
export const episodeIdFromPath = (pathname: string): string | null => {
  const m = pathname.match(/^\/episodes\/(?:.*-)?([0-9a-z]{8})\/?$/i);
  return m ? m[1].toLowerCase() : null;
};

// Case-insensitive: older ids are mixed-case (e.g. "bAgISEIK..."), URLs may not be
export const findEpisodeByIdPrefix = (videos: VideoEntry[], prefix: string) =>
  videos.find(v => v.id.toLowerCase().startsWith(prefix.toLowerCase()));

// Old entries use placeholders like "Not Available" instead of a real transcript
export const realTranscript = (t?: string) => {
  const text = (t || '').trim();
  return text.length > 20 ? text : '';
};

export const youtubeWatchUrl = (id: string) => {
  const match = (id || '').match(/(?:youtu\.be\/|youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/i);
  const cleanId = match ? match[1] : (id || '').trim();
  return cleanId ? `https://www.youtube.com/watch?v=${cleanId}&si=HGWebsite` : '';
};
