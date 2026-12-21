// --- GOOGLE ANALYTICS 4 EVENTS ---
// Sends named events to GA4 through the gtag.js snippet in index.html.
// Event parameters that should appear in GA4 reports must be registered once as
// custom dimensions (Admin → Custom definitions): menu_location, filter_type,
// filter_value, search_source, results_count, open_source, episode_title.

declare global {
  interface Window { gtag?: (...args: any[]) => void }
}

// Admins browsing the site would skew the numbers, so tracking pauses in Admin mode
let suppressed = false;
export const setTrackingSuppressed = (value: boolean) => { suppressed = value; };

export const trackEvent = (name: string, params: Record<string, string | number | boolean | undefined> = {}) => {
  if (suppressed || typeof window.gtag !== 'function') return;
  try {
    const clean = Object.fromEntries(
      Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== '')
        // GA4 drops parameter values longer than 100 characters
        .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 100) : v])
    );
    window.gtag('event', name, clean);
  } catch {
    /* analytics must never break the site */
  }
};
