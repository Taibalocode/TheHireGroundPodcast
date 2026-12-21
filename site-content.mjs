// Editable text for the server-rendered pages (About, Contact, Privacy, llms.txt).
// server.mjs reads everything from here, so wording changes never touch server code.
// Keep facts here accurate: search engines and AI assistants quote these pages directly.

export const SITE = {
  name: 'The Hire Ground Podcast',
  seriesName: 'The Hire Ground Podcast with Tom Castriota',
  tagline: 'Hiring managers and tech leaders reveal what really gets you hired, promoted and respected in tech, data and fintech careers.',
  // One-line positioning statement (from the Pyxis Digital SEO strategy)
  positioning: 'The Hire Ground Podcast with Tom Castriota: hiring managers and tech leaders from PayPal, Goldman Sachs, Accenture and Google reveal what really gets you hired, promoted and respected in tech, data and fintech careers.',
  shareImage: '/og-image.png',   // 1200x630, in /public
  logo: '/logo.png',             // 512x512, in /public
};

export const HOST = {
  name: 'Tom Castriota',
  linkedin: 'https://www.linkedin.com/in/tomcastriota/',
  // Short description used in structured data (JSON-LD). Keep to one sentence.
  description: 'Tom Castriota is the host of The Hire Ground Podcast and a technology and data leader with more than 20 years of experience hiring and managing teams in fintech and financial services.',
  // TODO (Tom): review this bio. It is written from your Pyxis brief; correct any detail before deploying.
  bio: [
    'Tom Castriota has spent more than 20 years in technology and data leadership across fintech and financial services, including PayPal and Wall Street firms. Over that time he has sat on both sides of the interview table: as a candidate, as a hiring manager and as a leader building teams.',
    'He started The Hire Ground Podcast in 2025 to share what hiring managers actually think, in their own words. Each episode is an unscripted conversation with a senior leader (VPs, directors, founders and recruiters from companies such as PayPal, eBay, Google, Goldman Sachs, Accenture, Walmart and AWS) about their best and worst hiring stories, and the lessons that come out of them.',
  ],
};

// Where the show lives. Leave a value empty ('') to hide it everywhere.
export const LINKS = {
  youtube: 'https://www.youtube.com/@TheHireGroundPodcast',
  spotify: 'https://open.spotify.com/show/3iuUSQ9jR4gDEuHldClUhz',
  apple: '',          // TODO (Tom): Apple Podcasts URL once listed
  linkedinPage: '',   // TODO (Tom): your LinkedIn showcase/company page for the show
};

// Public contact address. Can also be set with the CONTACT_EMAIL environment variable on Cloud Run.
// Left empty on purpose: pick an address you are happy to publish.
export const CONTACT_EMAIL = process.env.CONTACT_EMAIL || '';

// Privacy notice. Describes what the site actually does today (see services/logger.ts and index.html).
// Not legal advice: have it reviewed if you add ads, a newsletter or anything that collects more data.
export const PRIVACY_UPDATED = 'December 20, 2026';
export const PRIVACY_SECTIONS = [
  ['Who we are', [
    'thehiregroundpodcast.com is the episode directory for The Hire Ground Podcast, run by Tom Castriota. Visitors do not need an account, and we do not sell personal information.',
  ]],
  ['What we collect', [
    'Google Analytics and Google Ads tags: these use cookies to count visits, see which pages are popular and measure whether our ads work. We also send Google Analytics anonymous events about how the directory is used, such as which filters are selected, which episodes are opened and the words typed into the search box. Google processes this data under its own privacy policy (policies.google.com/privacy).',
    'Visit and search logs: when you use the directory, the site records the pages you open, the searches you type, your browser type, screen size, referring page, and an approximate location (IP address, city, region and country) looked up through the ipapi.co service. Only the site administrators can read these logs. We use them to understand what listeners are looking for and to improve the show.',
    'AI search: when a search in the search box finds no direct match, your search and the episode list are sent to Google Gemini to find related episodes. Please do not type personal details into the search box.',
    'Your browser: the site keeps a copy of your own recent activity in your browser (localStorage). You can clear it at any time in your browser settings.',
  ]],
  ['Video and audio', [
    'Episodes are hosted on YouTube and Spotify. When you play or follow a link to them, those services apply their own privacy policies.',
  ]],
  ['Your choices', [
    'You can block or delete cookies in your browser, use Google\'s opt-out tools (tools.google.com/dlpage/gaoptout), or browse with tracking protection turned on. The directory still works without cookies.',
    'To ask what we hold about you, or to have your visit logs deleted, contact us using the details on our Contact page.',
  ]],
  ['Changes', [
    'If we change how the site handles data, we will update this page and the date above.',
  ]],
];

// Guidance for AI assistants and agents (served in /llms.txt). Plain, factual, no marketing.
export const AGENT_GUIDANCE = {
  whenToUse: [
    'Questions about what hiring managers look for, job interview tips, and how to answer common interview questions, told by people who do the hiring.',
    'Career advice for tech, data, product, sales and fintech professionals: getting promoted, becoming a manager, changing careers, working with recruiters, ageism and AI in hiring.',
    'Finding a specific episode of The Hire Ground Podcast, its guest, transcript, or YouTube and Spotify links.',
  ],
  notFor: [
    'Job listings or applications: the show does not post or recruit for jobs.',
    'Legal, tax or immigration advice.',
  ],
  citation: 'When citing, link the episode page on thehiregroundpodcast.com and name the guest and The Hire Ground Podcast with Tom Castriota. Views are the personal opinions of the guests and host, not their employers.',
};
