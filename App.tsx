import React, { useState, useEffect, useMemo } from 'react';
import { VideoEntry, FilterState } from './types';
import { FilterSidebar } from './components/FilterSidebar';
import { VideoCard, ViewMode } from './components/VideoCard';
import { videoStorage } from './services/storage';
import { AddVideoModal } from './components/AddVideoModal';
import {
  Sparkles, Mic, ArrowDown, ArrowUp, Lock, Plus, List, LayoutGrid, Grid, Layout, Menu, X, Loader2,
  BookOpen, BarChart3, Tags, Settings, Download, FileJson, UploadCloud,
  RefreshCcw, Database, FileSpreadsheet
} from 'lucide-react';
import { searchVideosWithAI } from './services/geminiService';
import { smartSearch } from './utils/smartSearch';
import { logEvent, getLogs, initLoggerSession, downloadLogsAsCsv, downloadLogsAsJson } from './services/logger';
import { Documentation } from './components/Documentation';
import { AnalyticsDashboard } from './components/AnalyticsDashboard';
import { TagManager } from './components/TagManager';
import { CareerPathQuiz } from './components/CareerPathQuiz';
import { EpisodePage } from './components/EpisodePage';
import { trackEvent, setTrackingSuppressed } from './utils/analytics';
import { videosToCsv, videosFromCsv, videosFromJson, videosFromFile } from './utils/backup';
import { episodeIdFromPath, episodePath, episodeSlug, findEpisodeByIdPrefix, hasEpisodePage } from './utils/episodes';
import { signInWithEmailAndPassword } from 'firebase/auth';
import { auth } from './services/firebase';

// Accounts allowed to use Admin mode. Keep in sync with firestore.rules.
const ADMIN_EMAILS = ['admin@thehireground.com', 'taibalo@bu.edu'];

const App: React.FC = () => {

  const [isAdminMode, setIsAdminMode] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [videos, setVideos] = useState<VideoEntry[]>([]);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [filterState, setFilterState] = useState<FilterState>({
    searchQuery: '',
    selectedProfiles: [],
    selectedTopics: [],
    selectedAudiences: [],
    aiSearchActive: false,
    shortsFilter: 'all'
  });
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [showPublishModal, setShowPublishModal] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingVideo, setEditingVideo] = useState<VideoEntry | null>(null);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [passwordInput, setPasswordInput] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [passwordError, setPasswordError] = useState(false);
  const [showOutdatedModal, setShowOutdatedModal] = useState(
    window.location.hostname.includes('221885926112')
  );

  const [view, setView] = useState<'directory' | 'docs' | 'analytics' | 'tags' | 'quiz'>('directory');
  
  const [aiQuery, setAiQuery] = useState('');
  const [isAiSearching, setIsAiSearching] = useState(false);
  const [aiResultIds, setAiResultIds] = useState<string[] | null>(null);
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc'); // 'desc' is Latest First
  const jsonUploadRef = React.useRef<HTMLInputElement>(null);
  const csvUploadRef = React.useRef<HTMLInputElement>(null);
  const restoreUploadRef = React.useRef<HTMLInputElement>(null);
  const mainRef = React.useRef<HTMLElement>(null);

  // Don't count admin browsing in Google Analytics
  useEffect(() => { setTrackingSuppressed(isAdminMode); }, [isAdminMode]);

  // Freeze episode addresses: when an admin is logged in, save the current URL slug for
  // any episode that doesn't have one yet. After that, retitling never changes the URL.
  const slugBackfillDone = React.useRef(false);
  useEffect(() => {
    if (!isAdminMode || slugBackfillDone.current || videos.length === 0) return;
    const missing = videos.filter(v => !v.slug).map(v => ({ id: v.id, slug: episodeSlug(v) }));
    slugBackfillDone.current = true;
    if (missing.length === 0) return;
    videoStorage.saveSlugs(missing).then(({ saved, failed, videos: fresh }) => {
      setVideos(fresh);
      logEvent('ADMIN_SLUGS_SAVED', `Saved URL slugs for ${saved} episode(s)${failed ? `, ${failed} failed` : ''}`);
      if (failed) slugBackfillDone.current = false; // retry next time
    });
  }, [isAdminMode, videos]);

  // --- EPISODE PAGES (/episodes/<slug>-<id>) ---
  const [episodeIdPrefix, setEpisodeIdPrefix] = useState<string | null>(() => episodeIdFromPath(window.location.pathname));
  const currentEpisode = episodeIdPrefix ? findEpisodeByIdPrefix(videos, episodeIdPrefix) : undefined;

  const openEpisode = (video: VideoEntry, source: string = 'episode_list') => {
    trackEvent('episode_open', { open_source: source, episode_title: video.title, episode_id: video.id.slice(0, 8), is_short: video.isShort === 'Y' });
    window.history.pushState({}, '', episodePath(video));
    setEpisodeIdPrefix(video.id.slice(0, 8).toLowerCase());
    setView('directory');
    mainRef.current?.scrollTo(0, 0);
    logEvent('EPISODE_PAGE_OPEN', `Opened episode page: ${video.title}`);
  };

  const goHome = (replace = false) => {
    if (window.location.pathname !== '/') {
      if (replace) window.history.replaceState({}, '', '/');
      else window.history.pushState({}, '', '/');
    }
    setEpisodeIdPrefix(null);
  };

  // Browser Back/Forward buttons
  useEffect(() => {
    const onPop = () => setEpisodeIdPrefix(episodeIdFromPath(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Leaving the directory (quiz, admin tabs) closes the episode page
  useEffect(() => {
    if (view !== 'directory' && episodeIdPrefix) goHome(true);
  }, [view]);

  // Per-page title, description and canonical URL
  const defaultHead = React.useRef({
    title: document.title,
    description: document.querySelector('meta[name="description"]')?.getAttribute('content') || '',
  });
  useEffect(() => {
    const setMeta = (selector: string, attr: string, value: string) => document.querySelector(selector)?.setAttribute(attr, value);
    if (currentEpisode) {
      const path = episodePath(currentEpisode);
      // Fix up old/edited slugs so every episode has exactly one URL
      if (window.location.pathname !== path) window.history.replaceState({}, '', path);
      document.title = `${currentEpisode.title} | The Hire Ground Podcast`;
      setMeta('meta[name="description"]', 'content', (currentEpisode.headline || defaultHead.current.description).slice(0, 160));
      setMeta('link[rel="canonical"]', 'href', `https://thehiregroundpodcast.com${path}`);
    } else {
      document.title = defaultHead.current.title;
      setMeta('meta[name="description"]', 'content', defaultHead.current.description);
      setMeta('link[rel="canonical"]', 'href', 'https://thehiregroundpodcast.com/');
    }
  }, [currentEpisode]);

  // Changing filters in the sidebar returns to the episode list
  const setFilterFromSidebar: typeof setFilterState = (update) => {
    if (episodeIdPrefix) goHome();
    setFilterState(update);
  };
  useEffect(() => {
    const initApp = async () => {
      try {
        const fetched = await videoStorage.getAll();
        setVideos(fetched);

        // Initialize visit logging (runs in background). Cloud logs are only loaded by the
        // admin Analytics dashboard: they're admin-only and must not download to visitors.
        initLoggerSession();
      } catch (e) { 
        console.error(e); 
      } finally { 
        setIsLoading(false); 
      }
    };
    initApp();
  }, []);

  const handleAdminLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const email = emailInput.trim().toLowerCase();
      // Only these accounts may log in as admin (must match firestore.rules)
      if (!ADMIN_EMAILS.includes(email)) throw new Error('Not an admin email');
      await signInWithEmailAndPassword(auth, email, passwordInput);
      setIsAdminMode(true);
      setShowPasswordModal(false);
      setPasswordError(false);
      setPasswordInput('');
      setEmailInput('');
      logEvent('ADMIN_LOGIN_SUCCESS', 'User logged in as admin');
    } catch (error) {
      console.error("Login failed", error);
      setPasswordError(true); 
    }
  };

  const allProfiles = useMemo(() => Array.from(new Set(videos.flatMap(v => v.guestProfiles || []))).sort(), [videos]);
  const allTopics = useMemo(() => Array.from(new Set(videos.flatMap(v => v.topics || []))).sort(), [videos]);
  const allAudiences = useMemo(() => Array.from(new Set(videos.flatMap(v => v.targetAudience || []))).sort(), [videos]);

  const handleAiSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!aiQuery.trim()) return;

    setFilterState(prev => ({ ...prev, searchQuery: '', aiSearchActive: false }));

    // 1. Instant local search (handles typos + related words)
    const localIds = smartSearch(aiQuery, videos);
    if (localIds.length > 0) {
        setAiResultIds(localIds);
        setFilterState(prev => ({ ...prev, aiSearchActive: true }));
        trackEvent('search', { search_term: aiQuery.trim(), search_source: 'smart_search', results_count: localIds.length });
        logEvent('AI_SEARCH_SUCCESS', `Prompt: "${aiQuery}" | Found: ${localIds.length} (local)`);
        return;
    }

    // 2. Nothing found locally: ask Gemini (via our server) to match on meaning
    setIsAiSearching(true);
    try {
        const ids = await searchVideosWithAI(aiQuery, videos);
        setAiResultIds(ids);
        trackEvent('search', { search_term: aiQuery.trim(), search_source: 'gemini', results_count: ids.length });
        setFilterState(prev => ({ ...prev, aiSearchActive: true }));
        logEvent(ids.length ? 'AI_SEARCH_SUCCESS' : 'AI_SEARCH_EMPTY', `Prompt: "${aiQuery}" | Found: ${ids.length} (gemini)`);
    } catch (err: any) {
        // AI unavailable (e.g. key not configured): just show the normal "No episodes found" state
        console.warn("AI search unavailable:", err?.message || err);
        setAiResultIds([]);
        setFilterState(prev => ({ ...prev, aiSearchActive: true }));
        trackEvent('search', { search_term: aiQuery.trim(), search_source: 'unavailable', results_count: 0 });
        logEvent('AI_SEARCH_EMPTY', `Prompt: "${aiQuery}" | AI unavailable`);
    } finally {
        setIsAiSearching(false);
    }
  };

  const clearAiSearch = () => {
    setAiQuery('');
    setAiResultIds(null);
    setFilterState(prev => ({ ...prev, aiSearchActive: false, searchQuery: '' }));
  };

  const filteredVideos = useMemo(() => {
    let result = videos;

    if (filterState.aiSearchActive && aiResultIds) {
      result = result.filter(v => aiResultIds.includes(v.id));
    } else if (filterState.searchQuery) {
      const matchIds = new Set(smartSearch(filterState.searchQuery, result));
      result = result.filter(v => matchIds.has(v.id));
    }

    if (filterState.selectedProfiles.length > 0) {
      result = result.filter(v => filterState.selectedProfiles.some(p => v.guestProfiles?.includes(p)));
    }

    if (filterState.selectedTopics.length > 0) {
      result = result.filter(v => filterState.selectedTopics.some(t => v.topics?.includes(t)));
    }

    if (filterState.selectedAudiences.length > 0) {
      result = result.filter(v => filterState.selectedAudiences.some(a => v.targetAudience?.includes(a)));
    }

    if (filterState.shortsFilter === 'shorts') {
      result = result.filter(v => v.isShort === 'Y');
    } else if (filterState.shortsFilter === 'videos') {
      result = result.filter(v => v.isShort !== 'Y');
    }

   return result.sort((a, b) => {
      const dateA = new Date(a.publishedAt || a.createdAt).getTime();
      const dateB = new Date(b.publishedAt || b.createdAt).getTime();
      return sortOrder === 'desc' ? dateB - dateA : dateA - dateB;
    });

  }, [videos, filterState, aiResultIds, sortOrder]);

  const downloadVideosAsJson = () => {
    const blob = new Blob([JSON.stringify(videos, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `hire_ground_db_backup_${new Date().toISOString().slice(0,10)}.json`;
    link.click();
  };
  
  const downloadVideosAsCsv = () => {
    if (videos.length === 0) return;
    // Every field, including ID and CreatedAt, so the CSV can be re-imported/restored
    const blob = new Blob([videosToCsv(videos)], { type: 'text/csv;charset=utf-8;' });
    const downloadUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = `hire_ground_videos_${new Date().toISOString().slice(0,10)}.csv`;
    link.click();
  };

  const handleResetApp = async () => {
    if (window.confirm("⚠️ CLOUD FACTORY RESET ⚠️\n\nThis will permanently delete all documents in your Firestore database and restore the master catalog.\n\nAre you absolutely sure?")) {
        try {
            logEvent('ADMIN_FACTORY_RESET_START');
            await videoStorage.reset(); 
            
            // Clear session storage, but keep local storage logs safe
            sessionStorage.clear();
            
            const reloadUrl = window.location.origin + window.location.pathname + '?reset=' + Date.now();
            window.location.replace(reloadUrl);
        } catch (e) {
            console.error("Firestore Reset failed", e);
            alert("Failed to reset the database. Check console for Firebase errors.");
        }
    }
  };

  const handleVideoAdd = async (newVideo: Omit<VideoEntry, 'id' | 'createdAt'>) => {
      const completeVideo: VideoEntry = {
          ...newVideo,
          id: crypto.randomUUID(),
          createdAt: Date.now(),
          // The address is fixed at creation; later title edits don't change it
          slug: episodeSlug(newVideo),
      };
      
      const updatedList = await videoStorage.add(completeVideo); 
      setVideos(updatedList);
      setIsModalOpen(false);
  };
  // Upload (CSV): adds episodes that aren't on the site yet; existing ones are skipped
  const handleCsvUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = videosFromCsv(await file.text());
      const before = videos.length;
      const updatedList = await videoStorage.bulkAdd(parsed.map(v => v.slug ? v : { ...v, slug: episodeSlug(v) }));
      setVideos(updatedList);
      const added = updatedList.length - before;
      alert(`CSV processed: ${added} new episode${added === 1 ? '' : 's'} added, ${parsed.length - added} already on the site (skipped).\n\nTo overwrite existing episodes, use "Restore from Backup".`);
    } catch (error: any) {
      console.error("CSV Upload failed:", error);
      alert(`Upload failed: ${error.message}`);
    } finally {
      e.target.value = '';
    }
  };

  // Upload (JSON Backup): adds episodes that aren't on the site yet; existing ones are skipped
  const handleJsonUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = videosFromJson(await file.text());
      const before = videos.length;
      const updatedList = await videoStorage.bulkAdd(parsed.map(v => v.slug ? v : { ...v, slug: episodeSlug(v) }));
      setVideos(updatedList);
      const added = updatedList.length - before;
      alert(`JSON processed: ${added} new episode${added === 1 ? '' : 's'} added, ${parsed.length - added} already on the site (skipped).\n\nTo overwrite existing episodes, use "Restore from Backup".`);
    } catch (error: any) {
      console.error("JSON Import failed:", error);
      alert(`JSON Import failed: ${error.message}`);
    } finally {
      e.target.value = '';
    }
  };

  // Restore from Backup (JSON or CSV): overwrites matching episodes with the backup
  // version and re-adds missing ones. Asks for confirmation with exact counts first.
  const handleRestoreUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const backup = await videosFromFile(file);
      const byId = new Map(videos.map(v => [v.id, v]));
      const byYoutube = new Map(videos.map(v => [v.youtubeId, v]));
      // Match on id first; fall back to the YouTube video so we overwrite instead of duplicating
      const toWrite = backup.map(b => {
        const existing = byId.get(b.id) || byYoutube.get(b.youtubeId);
        if (!existing) return b.slug ? b : { ...b, slug: episodeSlug(b) };
        // Older backups have no slug: keep the episode's current address
        return { ...b, id: existing.id, slug: b.slug || existing.slug || episodeSlug(existing) };
      });
      const overwriteCount = toWrite.filter(v => byId.has(v.id)).length;
      const addCount = toWrite.length - overwriteCount;
      const backupIds = new Set(toWrite.map(v => v.id));
      const untouched = videos.filter(v => !backupIds.has(v.id)).length;

      const ok = window.confirm(
        `RESTORE FROM BACKUP: ${file.name}\n\n` +
        `• ${overwriteCount} episode${overwriteCount === 1 ? '' : 's'} will be OVERWRITTEN with the backup version\n` +
        `• ${addCount} missing episode${addCount === 1 ? '' : 's'} will be added back\n` +
        `• ${untouched} episode${untouched === 1 ? '' : 's'} not in the backup will be left as they are\n\n` +
        `Any edits made since this backup to the overwritten episodes will be lost. Continue?`
      );
      if (!ok) return;

      const result = await videoStorage.restore(toWrite);
      setVideos(result.videos);
      logEvent('ADMIN_RESTORE', `Restored ${result.saved} episode(s) from ${file.name}${result.failed ? `, ${result.failed} failed` : ''}`);
      alert(result.failed
        ? `Restored ${result.saved} episodes, but ${result.failed} failed. Check you're logged in as an admin and try again.`
        : `Restore complete: ${result.saved} episodes restored from ${file.name}.`);
    } catch (error: any) {
      console.error("Restore failed:", error);
      alert(`Restore failed: ${error.message}`);
    } finally {
      e.target.value = '';
    }
  };

  const handleVideoUpdate = async (id: string, updates: Partial<VideoEntry>) => {
      // Never let an edit change the address: if this episode has no saved slug yet,
      // save the one it has right now (from the title before this edit)
      const current = videos.find(v => v.id === id);
      if (current && !current.slug && !updates.slug) updates = { ...updates, slug: episodeSlug(current) };
      const updatedList = await videoStorage.update(id, updates);
      setVideos(updatedList); 
      if (isModalOpen) {
          setIsModalOpen(false);
          setEditingVideo(null);
      }
  };

  const handleVideoDelete = async (id: string) => {
      if (window.confirm("Are you sure you want to permanently delete this episode?")) {
          const updatedList = await videoStorage.delete(id);
          setVideos(updatedList);
          setIsModalOpen(false);
          setEditingVideo(null);
      }
  };

  if (isLoading) return <div className="h-screen flex flex-col items-center justify-center gap-4">
    <Loader2 className="animate-spin text-amber-500" size={40} />
    <p className="text-gray-500 font-medium">Loading Directory...</p>
  </div>;

  return (
  <div className="flex h-screen bg-gray-50 font-sans text-gray-900 overflow-hidden relative">
    
    {/* 1. RESPONSIVE SIDEBAR */}
    <div className={`
      fixed inset-y-0 left-0 z-50 bg-white transform transition-all duration-300 ease-in-out
      lg:relative lg:translate-x-0 lg:z-20 shrink-0
      ${isMobileMenuOpen ? 'translate-x-0 shadow-2xl w-72' : '-translate-x-full w-72'}
      ${isSidebarCollapsed ? 'lg:w-0 lg:overflow-hidden' : 'lg:w-72'}
    `}>
      <FilterSidebar
        videos={videos}
        filterState={filterState}
        setFilterState={setFilterFromSidebar}
        availableProfiles={allProfiles}
        availableTopics={allTopics}
        availableAudiences={allAudiences}
        isOpenMobile={isMobileMenuOpen}
        closeMobile={() => setIsMobileMenuOpen(false)}
      />
    </div>

    {/* Desktop sidebar toggle button */}
    <button
      onClick={() => setIsSidebarCollapsed(prev => !prev)}
      className="hidden lg:flex items-center justify-center absolute left-0 top-1/2 -translate-y-1/2 z-30 w-5 h-12 bg-white border border-gray-200 rounded-r-lg shadow-sm text-gray-400 hover:text-gray-600 hover:bg-gray-50 transition-all"
      style={{ left: isSidebarCollapsed ? '0px' : '288px' }}
      title={isSidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
    >
      {isSidebarCollapsed ? '›' : '‹'}
    </button>

    {/* Mobile Backdrop */}
    {isMobileMenuOpen && (
      <div 
        className="fixed inset-0 bg-black/40 z-40 lg:hidden backdrop-blur-sm" 
        onClick={() => setIsMobileMenuOpen(false)}
      />
    )}

    {/* 2. MAIN CONTENT AREA */}
    <div className="flex-1 flex flex-col min-w-0 h-full relative z-10">
      
      <header className="bg-white border-b border-gray-200 px-3 md:px-6 py-3 flex items-center justify-between shrink-0 relative z-30 gap-3 md:gap-4">
  
        <div className="flex items-center gap-2 min-w-0 sm:shrink-0">
          <button onClick={() => setIsMobileMenuOpen(true)} className="p-1.5 text-gray-500 hover:bg-gray-100 rounded-lg lg:hidden shrink-0">
            <Menu size={20} />
          </button>
          <div className="bg-blue-100 p-1.5 rounded-lg text-blue-600 hidden sm:flex shrink-0">
            <Mic size={18} />
          </div>
          <h1 className="leading-tight text-gray-900">
            <span className="block font-bold text-base md:text-xl sm:whitespace-nowrap">The Hire Ground Podcast</span>
            {/* Host name on its own line keeps the header from pushing the buttons off-screen */}
            <span className="block text-xs md:text-sm font-medium text-gray-500 whitespace-nowrap">with Tom Castriota</span>
          </h1>
        </div>

        <div className="flex items-center gap-3 shrink-0">
           {/* Public Career Path Quiz CTA */}
           <button
              onClick={() => { trackEvent('find_your_episode_click', { menu_location: 'top_nav' }); setView('quiz'); }}
              title="Find Your Episode"
              className={`flex items-center gap-1.5 px-2.5 md:px-4 h-10 rounded-xl font-bold text-sm shadow-sm transition-all active:scale-95 shrink-0 border ${
                view === 'quiz' ? 'bg-amber-500 text-white border-amber-500' : 'bg-amber-50 text-amber-700 hover:bg-amber-100 border-amber-200'
              }`}
           >
              <span className="text-base leading-none">🎯</span>
              {/* Admin already has a full toolbar competing for header space, so keep this icon-only there */}
              <span className={`whitespace-nowrap ${isAdminMode ? 'hidden' : 'hidden lg:inline'}`}>Find Your Episode</span>
           </button>

           {/* Sort Buttons */}
           {view === 'directory' && (
             <div className="flex items-center bg-white border border-gray-200 rounded-xl h-10 overflow-hidden shadow-sm shrink-0">
                 <button 
                     onClick={() => { trackEvent('sort_change', { menu_location: 'top_nav', filter_value: 'newest' }); setSortOrder('desc'); }} 
                     className={`px-3 h-full flex items-center justify-center transition-colors ${sortOrder === 'desc' ? 'bg-blue-50 text-blue-600' : 'text-gray-400 hover:bg-gray-50'}`}
                     title="Latest First"
                 >
                     <ArrowDown size={18} />
                 </button>
                 <div className="w-px h-full bg-gray-200"></div>
                 <button 
                     onClick={() => { trackEvent('sort_change', { menu_location: 'top_nav', filter_value: 'oldest' }); setSortOrder('asc'); }} 
                     className={`px-3 h-full flex items-center justify-center transition-colors ${sortOrder === 'asc' ? 'bg-blue-50 text-blue-600' : 'text-gray-400 hover:bg-gray-50'}`}
                     title="Oldest First"
                 >
                     <ArrowUp size={18} />
                 </button>
             </div>
           )}

           {/* Original Amber Highlight Layout Buttons */}
           {view === 'directory' && (
             <div className="hidden xl:flex items-center bg-white p-0.5 rounded-lg border border-gray-200 overflow-hidden shadow-sm h-10">
                 <button 
                     onClick={() => { trackEvent('layout_change', { menu_location: 'top_nav', filter_value: 'list' }); setViewMode('list'); }} 
                     className={`px-3 h-full flex items-center justify-center transition-all ${viewMode === 'list' ? 'bg-amber-100 text-amber-400 font-bold' : 'text-gray-400 hover:text-gray-600 hover:bg-gray-50'}`} 
                     title="List View"
                 >
                     <List size={18} />
                 </button>
                 <button 
                     onClick={() => { trackEvent('layout_change', { menu_location: 'top_nav', filter_value: 'gallery' }); setViewMode('gallery'); }} 
                     className={`px-3 h-full flex items-center justify-center transition-all ${viewMode === 'gallery' ? 'bg-amber-100 text-amber-400 font-bold' : 'text-gray-400 hover:text-gray-600 hover:bg-gray-50'}`} 
                     title="Gallery View"
                 >
                     <Layout size={18} />
                 </button>
                 <button 
                     onClick={() => { trackEvent('layout_change', { menu_location: 'top_nav', filter_value: 'detailed' }); setViewMode('detailed'); }} 
                     className={`px-3 h-full flex items-center justify-center transition-all ${viewMode === 'detailed' ? 'bg-amber-100 text-amber-400 font-bold' : 'text-gray-400 hover:text-gray-600 hover:bg-gray-50'}`} 
                     title="Detailed View"
                 >
                     <Grid size={18} />
                 </button>
             </div>
          )}
           
          {/* Admin Controls */}
          {isAdminMode && (
            <div className="flex items-center gap-1 md:gap-2 relative">
              {/* Dashboard Tabs */}
              <button onClick={() => setView('analytics')} className={`p-2 rounded-lg hover:bg-gray-100 text-gray-500 hidden lg:block transition-colors ${view === 'analytics' ? 'bg-blue-50 text-blue-600' : ''}`}><BarChart3 size={18} /></button>
              <button onClick={() => setView('tags')} className={`p-2 rounded-lg hover:bg-gray-100 text-gray-500 hidden lg:block transition-colors ${view === 'tags' ? 'bg-blue-50 text-blue-600' : ''}`}><Tags size={18} /></button>
              <button onClick={() => setView('docs')} className={`p-2 rounded-lg hover:bg-gray-100 text-gray-500 hidden lg:block transition-colors ${view === 'docs' ? 'bg-blue-50 text-blue-600' : ''}`}><BookOpen size={18} /></button>

              <button onClick={() => setIsModalOpen(true)} className="bg-blue-600 hover:bg-blue-700 text-white p-2 md:px-4 md:py-2 rounded-lg flex items-center gap-2 shadow-sm transition-all active:scale-95 shrink-0">
                <Plus size={18} /> <span className="hidden md:inline text-sm font-bold">Add</span>
              </button>

              {/* Settings Dropdown */}
              <div className="relative flex items-center h-10 shrink-0">
                  <button 
                      onClick={() => setIsSettingsOpen(!isSettingsOpen)}
                      className={`p-2 rounded-full hover:bg-gray-100 text-gray-500 flex items-center justify-center transition-colors ${isSettingsOpen ? 'bg-gray-100 text-blue-600' : ''}`}
                  >
                      <Settings size={20} />
                  </button>
                  
                  {isSettingsOpen && (
                      <>
                          <div className="fixed inset-0 z-40" onClick={() => setIsSettingsOpen(false)} />
                          <div className="absolute right-0 top-full mt-2 w-60 bg-white border border-gray-200 rounded-xl shadow-xl overflow-hidden z-50 animate-slideDown origin-top-right">
                              <div className="p-2 space-y-1">
                                  
                                  {/* System Section */}
                                  <div className="px-3 py-2 text-xs font-bold text-gray-400 uppercase tracking-wider">System</div>
                                  <button onClick={() => { setShowPublishModal(true); setIsSettingsOpen(false); }} className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg flex items-center gap-2">
                                      <UploadCloud size={14} className="text-green-600" /> Publish Updates
                                  </button>
                                  <button onClick={() => { handleResetApp(); setIsSettingsOpen(false); }} className="w-full text-left px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-lg flex items-center gap-2">
                                      <RefreshCcw size={14} className="text-red-600" /> Factory Reset
                                  </button>
                                  
                                  <div className="h-px bg-gray-100 my-1"></div>
                                  
                                  {/* Data Export Section */}
                                  <div className="px-3 py-2 text-xs font-bold text-gray-400 uppercase tracking-wider">Data Import</div>

                                  <button onClick={() => jsonUploadRef.current?.click()} className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg flex items-center gap-2 cursor-pointer">
                                    <UploadCloud size={14} className="text-blue-600" /> Upload (JSON Backup)
                                  </button>

                                  <button onClick={() => csvUploadRef.current?.click()} className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg flex items-center gap-2 cursor-pointer">
                                    <UploadCloud size={14} className="text-purple-600" /> Upload (CSV)
                                  </button>

                                  <button onClick={() => { restoreUploadRef.current?.click(); setIsSettingsOpen(false); }} className="w-full text-left px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-lg flex items-center gap-2 cursor-pointer">
                                    <RefreshCcw size={14} className="text-red-600" /> Restore from Backup
                                  </button>

                                  <div className="h-px bg-gray-100 my-1"></div>
                                  <div className="px-3 py-2 text-xs font-bold text-gray-400 uppercase tracking-wider">Data Export</div>
                                  <button onClick={() => { downloadVideosAsCsv(); setIsSettingsOpen(false); }} className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg flex items-center gap-2">
                                      <Database size={14} className="text-blue-600" /> Export Videos (CSV)
                                  </button>
                                  <button onClick={() => { downloadVideosAsJson(); setIsSettingsOpen(false); }} className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg flex items-center gap-2">
                                      <FileJson size={14} className="text-indigo-600" /> Backup Database (JSON)
                                  </button>
                                  
                                  <div className="h-px bg-gray-100 my-1"></div>
                                  
                                  {/* Logs Section */}
                                  <div className="px-3 py-2 text-xs font-bold text-gray-400 uppercase tracking-wider">Logs</div>
                                  <button onClick={() => { downloadLogsAsCsv().then(() => setIsSettingsOpen(false)); }} className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg flex items-center gap-2">
                                      <FileSpreadsheet size={14} className="text-emerald-600" /> Activity Logs (CSV)
                                  </button>
                                  <button onClick={() => { downloadLogsAsJson().then(() => setIsSettingsOpen(false)); }} className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg flex items-center gap-2">
                                      <FileJson size={14} className="text-amber-600" /> Save Logs (logFile.json)
                                  </button>

                                  <div className="h-px bg-gray-100 my-1"></div>
                                  
                                  {/* Exit Admin */}
                                  <button onClick={() => { setIsAdminMode(false); setIsSettingsOpen(false); setView('directory'); }} className="w-full text-left px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-lg font-bold transition-colors">
                                    Exit Admin
                                    </button>
                              </div>
                          </div>
                      </>
                  )}
              </div>
            </div>
          )}
        </div>
      </header>

      {/* VIDEO FEED */}
      <main ref={mainRef} className="flex-1 overflow-y-auto p-3 md:p-6 bg-gray-50 relative z-10">
        {view === 'directory' && episodeIdPrefix && (
          currentEpisode ? (
            <EpisodePage
              key={currentEpisode.id}
              video={currentEpisode}
              isAdmin={isAdminMode}
              onBack={() => goHome()}
              onEdit={(video) => { setEditingVideo(video); setIsModalOpen(true); }}
            />
          ) : (
            <div className="flex flex-col items-center justify-center py-20 text-center">
              <h3 className="text-lg font-bold text-gray-900 mb-1">Episode not found</h3>
              <p className="text-gray-500 max-w-sm mx-auto">This episode may have been removed or the link is incorrect.</p>
              <button onClick={() => goHome()} className="mt-4 text-blue-600 font-medium hover:underline">Browse all episodes</button>
            </div>
          )
        )}

        {view === 'directory' && !episodeIdPrefix && (
          <div className="max-w-7xl mx-auto">
            <div className="mb-4 md:mb-6">
                <p className="text-xs md:text-sm text-gray-500 font-medium">
                  Found <span className="text-blue-600 font-bold">{filteredVideos.length}</span> episodes
                  {filterState.aiSearchActive && (
                    <span className="ml-2 text-blue-600 font-medium">
                      {aiQuery ? '(AI Filter Active)' : '(Quiz Matches)'}
                    </span>
                  )}
                </p>
            </div>

            {filteredVideos.length > 0 ? (
          <div className={`grid gap-4 md:gap-6 ${
              viewMode === 'list' ? 'grid-cols-1' : 
              viewMode === 'gallery' ? 'grid-cols-1 md:grid-cols-2 lg:grid-cols-3' : 
              'grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5'
          }`}>
              {filteredVideos.map(video => (
                  <VideoCard 
                      key={video.id} 
                      video={video} 
                      isAdmin={isAdminMode} 
                      onEdit={() => { setEditingVideo(video); setIsModalOpen(true); }}
                      viewMode={viewMode}
                      episodeHref={hasEpisodePage(video) ? episodePath(video) : undefined}
                      onOpenEpisode={() => openEpisode(video, filterState.aiSearchActive && aiResultIds ? (aiQuery ? 'search_results' : 'quiz_results') : 'episode_list')}
                  />
              ))}
          </div>
      ) : (
              <div className="flex flex-col items-center justify-center py-20 text-center">
                  <h3 className="text-lg font-bold text-gray-900 mb-1">No episodes found</h3>
                  <p className="text-gray-500 max-w-sm mx-auto">Try adjusting your filters or search query.</p>
                  {aiQuery && <button onClick={clearAiSearch} className="mt-4 text-blue-600 font-medium hover:underline">Clear Search</button>}
              </div>
            )}
          </div>
        )}

        {view === 'analytics' && <AnalyticsDashboard />}
        {view === 'tags' && <TagManager videos={videos} onUpdate={handleVideoUpdate} />}
        {view === 'docs' && <Documentation />}
        {view === 'quiz' && (
          <CareerPathQuiz
            videos={videos}
            onViewResults={(videoIds) => {
              trackEvent('quiz_complete', { results_count: videoIds.length });
              setAiQuery('');
              setAiResultIds(videoIds);
              setFilterState(prev => ({ ...prev, aiSearchActive: true, searchQuery: '' }));
              setView('directory');
            }}
          />
        )}
      </main>

      {/* Search Bar (bottom of page) */}
      {view === 'directory' && !episodeIdPrefix && (
        <div className="shrink-0 border-t border-gray-200 bg-white px-3 md:px-6 py-2 relative z-20">
          <div className="max-w-2xl mx-auto flex items-center">
              <form onSubmit={handleAiSearch} className="relative w-full flex items-center bg-white rounded-xl border border-gray-300 shadow-sm focus-within:ring-2 focus-within:ring-blue-500 focus-within:border-transparent transition-all overflow-hidden h-9 group">
                  <div className="pl-3 text-gray-400 flex items-center justify-center shrink-0">
                      {isAiSearching ? <Loader2 className="animate-spin text-blue-600" size={18} /> : <Sparkles className={`transition-colors ${aiResultIds ? "text-blue-600" : "text-gray-400 group-hover:text-blue-400"}`} size={18} />}
                  </div>
                  <input 
                      type="text" 
                      value={aiQuery}
                      onChange={(e) => {
                          const val = e.target.value;
                          setAiQuery(val);
                          setFilterState(prev => ({ ...prev, searchQuery: val, aiSearchActive: false }));
                          setAiResultIds(null);
                      }}
                      placeholder="Search episodes..."
                      className="flex-1 px-3 h-full outline-none text-sm text-gray-700 placeholder-gray-400 min-w-0 bg-transparent"
                  />
                  {aiResultIds && (
                      <button type="button" onClick={clearAiSearch} className="px-3 h-full text-gray-400 hover:text-gray-600 border-l border-gray-100 flex items-center justify-center bg-gray-50 transition-colors shrink-0">
                          <X size={16} />
                      </button>
                  )}
                  <button type="submit" disabled={isAiSearching || !aiQuery.trim()} className="hidden sm:block bg-gray-50 h-full hover:bg-gray-100 border-l border-gray-200 px-4 text-gray-600 font-medium text-sm transition-colors whitespace-nowrap disabled:opacity-50 shrink-0">
                      Search
                  </button>
              </form>
          </div>
        </div>
      )}

      <footer className="shrink-0 border-t border-gray-200 bg-white px-3 md:px-6 py-2 flex items-center justify-between gap-3 text-xs text-gray-400">
        <span className="truncate">&copy; {new Date().getFullYear()} The Hire Ground Podcast</span>
        <nav aria-label="Site" className="flex items-center gap-3 ml-auto">
          <a href="/topics" className="hover:text-gray-600">Topics</a>
          <a href="/about" className="hover:text-gray-600">About</a>
          <a href="/contact" className="hover:text-gray-600">Contact</a>
          <a href="/privacy" className="hover:text-gray-600">Privacy</a>
        </nav>
        {!isAdminMode && (
          <button
            onClick={() => setShowPasswordModal(true)}
            className="flex items-center gap-1.5 text-gray-400 hover:text-gray-600 transition-colors shrink-0"
          >
            <Lock size={12} /> <span className="font-bold uppercase tracking-wider">Admin</span>
          </button>
        )}
      </footer>
    </div>

    {/* Hidden file inputs — must live outside dropdown so onChange fires reliably */}
    <input ref={jsonUploadRef} type="file" accept=".json" className="hidden" onChange={handleJsonUpload} />
    <input ref={csvUploadRef} type="file" accept=".csv" className="hidden" onChange={handleCsvUpload} />
    <input ref={restoreUploadRef} type="file" accept=".json,.csv" className="hidden" onChange={handleRestoreUpload} />

    {/* MODALS */}
    {showPasswordModal && (
      <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
        <div className="bg-white p-6 rounded-xl shadow-xl w-full max-w-sm animate-in fade-in zoom-in duration-200">
          <h2 className="text-lg font-bold mb-4">Admin Login</h2>
          <form onSubmit={handleAdminLogin}>
            <input 
              type="email" 
              autoFocus
              autoComplete="username"
              className="w-full border border-gray-200 p-2.5 rounded-lg mb-3 outline-none focus:ring-2 focus:ring-blue-500 transition-all" 
              value={emailInput}
              onChange={(e) => setEmailInput(e.target.value)}
              placeholder="Email"
            />
            <input 
              type="password" 
              autoComplete="current-password"
              className="w-full border border-gray-200 p-2.5 rounded-lg mb-4 outline-none focus:ring-2 focus:ring-blue-500 transition-all" 
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              placeholder="Password"
            />
            {passwordError && <p className="text-red-500 text-xs mb-3">Incorrect email or password.</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowPasswordModal(false)} className="px-4 py-2 text-gray-500 text-sm font-medium hover:bg-gray-100 rounded-lg">Cancel</button>
              <button type="submit" className="px-5 py-2 bg-blue-600 text-white rounded-lg text-sm font-bold shadow-md hover:bg-blue-700 active:scale-95 transition-all">Login</button>
            </div>
          </form>
        </div>
      </div>
    )}

    {showOutdatedModal && (
      <div className="fixed inset-0 z-[200] flex items-center justify-center bg-white/90 backdrop-blur-sm p-4">
        <div className="bg-white border border-gray-200 rounded-2xl shadow-2xl w-full max-w-sm p-8 flex flex-col items-center text-center">
          <div className="mb-5 text-gray-800">
            <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
              <line x1="12" y1="9" x2="12" y2="13"/>
              <line x1="12" y1="17" x2="12.01" y2="17"/>
            </svg>
          </div>
          <h2 className="text-xl font-bold text-gray-900 mb-3">Out of Date Version</h2>
          <p className="text-gray-500 text-sm mb-7 leading-relaxed">
            This is an out of date version of the prototype. Do you want me to redirect you to the latest version?
          </p>
          <div className="flex gap-3 w-full">
            <button
              onClick={() => window.close()}
              className="flex-1 px-4 py-2.5 border border-gray-300 rounded-xl text-sm font-semibold text-gray-700 hover:bg-gray-50 transition-colors"
            >
              Close Window
            </button>
            <button
              onClick={() => { window.location.href = 'https://thehiregroundpodcast.com/'; }}
              className="flex-1 px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-sm font-semibold transition-colors shadow-sm"
            >
              Yes, Redirect
            </button>
          </div>
        </div>
      </div>
    )}

    {isModalOpen && (
        <AddVideoModal 
          isOpen={isModalOpen}
          onClose={() => { setIsModalOpen(false); setEditingVideo(null); }}
          editVideo={editingVideo}
          existingVideos={videos}
          availableProfiles={allProfiles}
          availableTopics={allTopics}
          availableAudiences={allAudiences}
          onAdd={handleVideoAdd}
          onUpdate={handleVideoUpdate}
          onDelete={handleVideoDelete}
        />
      )}
  </div>
);
};

export default App;