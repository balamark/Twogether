import React, { useState, useCallback, useEffect, useRef } from 'react';
import { Heart, FileText, Plus, Filter, Play, Pencil, X, Store, ArrowDownWideNarrow, LayoutGrid, List, Gamepad2, ChevronDown, ArrowUp, ChevronLeft, ChevronRight, Share2, Search, SlidersHorizontal } from 'lucide-react';
import type { Notification } from './ErrorNotification';
import { useScrollLock } from '../hooks/useScrollLock';
import { useHistoryState } from '../hooks/useHistoryState';
import { apiService } from '../services/api';
import type { MarketplaceScript } from '../services/api';
import StarRating from './StarRating';
import MarketplaceScriptDetail from './MarketplaceScriptDetail';
import ScriptVideoRef from './ScriptVideoRef';
import PetalSelect from './PetalSelect';
import { useTimezone } from '../contexts/TimezoneContext';
import { formatYmdInTz, formatDate } from '../utils/datetime';
import { scriptHasUnresolvedGenderTokens, isVideoUrl, thumbSrc } from '../utils/script';
import { useCachedQuery, userKey } from '../services/queryCache';
import { tr, dateLocale } from '../i18n/tr';

interface RoleplayScript {
  id: string;
  title: string;
  category: 'romantic' | 'adventurous' | 'school' | 'bold';
  scenario: string;
  /** Scenario location (場景地點) — filterable. Mirrors App's RoleplayScript. */
  location?: string | null;
  productCode?: string | null;
  trailerUrl?: string | null;
  image?: string;
  script: string;
  isCustom?: boolean;
  isPublic?: boolean;
  createdBy?: string;
  createdAt?: string;
  tags?: string[];
  duration?: string;
  photos?: string[];
}

interface RoleplayViewProps {
  defaultRoleplayScripts: RoleplayScript[];
  customScripts: RoleplayScript[];
  roleplayFilter: string;
  setRoleplayFilter: React.Dispatch<React.SetStateAction<string>>;
  setShowScriptUploadModal: React.Dispatch<React.SetStateAction<boolean>>;
  parseScriptContent: (content: string) => string;
  addIntimateRecord: (
    date: string,
    time: string,
    mood: string,
    notes: string,
    photo?: string,
    description?: string,
    duration?: string,
    location?: string,
    roleplayScript?: string,
    activityType?: string
  ) => void;
  onEditScript?: (script: RoleplayScript) => void;
  showNotification: (notification: Omit<Notification, 'id'>) => void;
  favoriteScriptIds: Set<string>;
  onToggleFavorite: (scriptId: string) => void;
  onUnpublishScript?: (scriptId: string) => Promise<void>;
  initialScriptTitle?: string | null;
  onInitialScriptConsumed?: () => void;
  // ?market=<uuid> deep link: open this marketplace script's detail once.
  initialMarketplaceScriptId?: string | null;
  onInitialMarketplaceConsumed?: () => void;
  // Mirrors users.show_adult_scripts. Part of the marketplace cache key so
  // turning it on refetches the list instead of painting the filtered one.
  showAdultScripts?: boolean;
  onEnableAdultScripts?: () => Promise<void> | void;
  renderGames?: () => React.ReactNode;
}

const CATEGORY_META: Record<RoleplayScript['category'], { label: string; emoji: string; tint: string }> = {
  romantic:    { label: tr('浪漫', 'Romantic'), emoji: '💕', tint: 'from-petal-rose-soft to-petal-cream-2' },
  adventurous: { label: tr('冒險', 'Adventurous'), emoji: '🔥', tint: 'from-petal-rose to-petal-rose-soft' },
  school:      { label: tr('校園', 'School'), emoji: '🏫', tint: 'from-petal-sage/40 to-petal-cream-2' },
  bold:        { label: tr('大膽', 'Bold'), emoji: '🧨', tint: 'from-petal-rose-deep/30 to-petal-rose-soft' },
};

// Editorial placeholder shown when a script has no thumbnail. Uses the
// category-tinted cream gradient + the category's small emoji, rendered as
// a quiet card rather than a stark grey box.
const ScriptThumbPlaceholder: React.FC<{
  category: RoleplayScript['category'];
  title: string;
  className?: string;
}> = ({ category, title, className = '' }) => {
  const meta = CATEGORY_META[category];
  return (
    <div className={`relative w-full h-full bg-gradient-to-br ${meta.tint} flex items-center justify-center overflow-hidden ${className}`}>
      <span className="text-2xl opacity-60 saturate-75" aria-hidden>{meta.emoji}</span>
      <span className="absolute bottom-1.5 right-2 font-display italic font-light text-[10px] text-petal-ink-soft/70 truncate max-w-[80%] text-right">
        {title}
      </span>
    </div>
  );
};

type ViewMode = 'grid' | 'list';

// Per-section view mode (grid/list) persisted under its own localStorage key so
// each section — favorites, custom, collection, all, marketplace — remembers its
// own preference independently rather than sharing one global toggle.
function usePersistedViewMode(key: string, fallback: ViewMode = 'grid') {
  const [mode, setMode] = useState<ViewMode>(() => {
    try {
      const v = localStorage.getItem(key);
      return v === 'list' || v === 'grid' ? v : fallback;
    } catch {
      return fallback;
    }
  });
  useEffect(() => {
    try { localStorage.setItem(key, mode); } catch { /* ignore */ }
  }, [key, mode]);
  return [mode, setMode] as const;
}

// Persisted boolean (collapsed/expanded), so a section the user opens once stays
// open on the next visit. Defaults apply only when nothing is stored yet.
function usePersistedBool(key: string, fallback: boolean) {
  const [val, setVal] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v === '1';
    } catch {
      return fallback;
    }
  });
  useEffect(() => {
    try { localStorage.setItem(key, val ? '1' : '0'); } catch { /* ignore */ }
  }, [key, val]);
  return [val, setVal] as const;
}

// Small grid/list segmented control shown in each section header.
const ViewToggle: React.FC<{
  mode: ViewMode;
  setMode: (m: ViewMode) => void;
  idPrefix: string;
}> = ({ mode, setMode, idPrefix }) => (
  <div className="flex items-center gap-0.5 flex-shrink-0">
    <button
      type="button"
      onClick={() => setMode('grid')}
      data-testid={`${idPrefix}-view-toggle-grid`}
      aria-label={tr("縮圖檢視", 'Grid view')}
      aria-pressed={mode === 'grid'}
      className={`p-1.5 rounded-md transition-colors ${
        mode === 'grid' ? 'text-petal-ink bg-petal-cream-2' : 'text-petal-muted hover:text-petal-ink'
      }`}
    >
      <LayoutGrid className="w-4 h-4" strokeWidth={1.5} />
    </button>
    <button
      type="button"
      onClick={() => setMode('list')}
      data-testid={`${idPrefix}-view-toggle-list`}
      aria-label={tr("列表檢視", 'List view')}
      aria-pressed={mode === 'list'}
      className={`p-1.5 rounded-md transition-colors ${
        mode === 'list' ? 'text-petal-ink bg-petal-cream-2' : 'text-petal-muted hover:text-petal-ink'
      }`}
    >
      <List className="w-4 h-4" strokeWidth={1.5} />
    </button>
  </div>
);

const EMPTY_MARKET: MarketplaceScript[] = [];

const RoleplayView: React.FC<RoleplayViewProps> = ({
  defaultRoleplayScripts,
  customScripts,
  roleplayFilter,
  setRoleplayFilter,
  setShowScriptUploadModal,
  parseScriptContent,
  addIntimateRecord,
  onEditScript,
  showNotification,
  favoriteScriptIds,
  onToggleFavorite,
  onUnpublishScript,
  initialScriptTitle,
  onInitialScriptConsumed,
  initialMarketplaceScriptId,
  onInitialMarketplaceConsumed,
  showAdultScripts = false,
  onEnableAdultScripts,
  renderGames,
}) => {
  const tz = useTimezone();
  const [selectedScript, setSelectedScript] = useState<RoleplayScript | null>(null);
  // Modal open-state lives in browser history so 上一頁 closes the script
  // instead of leaving the page; the list keeps its scroll position under it.
  const [showScriptModal, setShowScriptModal] = useHistoryState('roleplay:script', false, { scrollTop: false });

  // Id of the script currently being shared to the partner's email (disables
  // that card's share button while the request is in flight).
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  // A forward/back into an entry whose script object is gone (remount) has
  // nothing to show — drop the flag so the next open pushes a fresh entry.
  useEffect(() => {
    if (showScriptModal && !selectedScript) setShowScriptModal(false, { replace: true });
    // Closed by 上一頁 (not closeModal): don't leave the photo lightbox floating.
    if (!showScriptModal) setLightboxOpen(false);
  }, [showScriptModal, selectedScript, setShowScriptModal]);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  // In-modal photo paging for the preview image (arrows / swipe) so users can
  // browse the photo series without opening the fullscreen lightbox.
  const [modalPhotoIndex, setModalPhotoIndex] = useState(0);
  const photoTouchX = useRef<number | null>(null);
  // Tracks whether the current modal viewing has been "begun" — i.e. user
  // explicitly clicked "開始扮演" and we recorded an intimacy moment. View
  // alone does NOT record; only this transition does.
  const [hasBegun, setHasBegun] = useState(false);

  // View mode (grid/list) for the unified 我的劇本 list and the 收藏 section.
  const [mineView, setMineView] = usePersistedViewMode('roleplayView:mine', 'grid');
  // Free-text search across 我的劇本 — title / scenario / tag, case-insensitive.
  const [mineQuery, setMineQuery] = useState('');
  // Tag filter — user-defined script tags can be many, so they're hidden behind
  // a 「查看所有標籤」 toggle and act as an extra filter on top of the chip.
  const [showAllTags, setShowAllTags] = useState(false);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  // Scenario-location filter (場景地點) — an extra AND filter like activeTag.
  const [activeLocation, setActiveLocation] = useState<string | null>(null);
  // Locations can number in the dozens, so (like tags) they live behind a
  // collapsed 「📍 地點」 toggle instead of taking over the page.
  const [showAllLocations, setShowAllLocations] = useState(false);
  const [collectionView, setCollectionView] = usePersistedViewMode('roleplayView:collection', 'grid');
  const [marketplaceView, setMarketplaceView] = usePersistedViewMode('roleplayView:marketplace', 'list');

  // 收藏劇本 (marketplace favorites) is collapsed by default so the page stays
  // short on mobile; the choice sticks.
  const [collectionOpen, setCollectionOpen] = usePersistedBool('roleplayOpen:collection', false);

  // Anchor for the 收藏 section's own layout.
  const collectionRef = useRef<HTMLDivElement>(null);

  // Floating back-to-top button — shown once the user has scrolled past a screenful.
  const [showBackToTop, setShowBackToTop] = useState(false);
  useEffect(() => {
    const onScroll = () => setShowBackToTop(window.scrollY > 600);
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Marketplace state — discoverable public scripts shared by other users.
  const [mainTab, setMainTab] = useState<'mine' | 'marketplace' | 'games'>('mine');
  const [marketplaceSort, setMarketplaceSort] = useState<'rating' | 'recent' | 'popular'>('rating');
  const [marketplaceCategory, setMarketplaceCategory] = useState<'all' | RoleplayScript['category']>('all');
  const [showMarketFilters, setShowMarketFilters] = useState(false);
  // Server-side text search (title / scenario / location) — debounced so we
  // don't fire a request per keystroke; stays fast at 1000+ scripts.
  const [marketplaceQuery, setMarketplaceQuery] = useState('');
  const [debouncedMarketplaceQuery, setDebouncedMarketplaceQuery] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebouncedMarketplaceQuery(marketplaceQuery.trim()), 350);
    return () => clearTimeout(t);
  }, [marketplaceQuery]);
  const [marketplaceDetailId, setMarketplaceDetailId] = useHistoryState<string | null>('roleplay:market', null, { scrollTop: false });
  // Open a shared marketplace link (?market=<uuid>) on the detail the player
  // already uses, then drop the pending id so a later render doesn't reopen it.
  useEffect(() => {
    if (!initialMarketplaceScriptId) return;
    setMainTab('marketplace');
    setMarketplaceDetailId(initialMarketplaceScriptId);
    onInitialMarketplaceConsumed?.();
  }, [initialMarketplaceScriptId, onInitialMarketplaceConsumed, setMainTab, setMarketplaceDetailId]);
  // Both lists are cached (src/services/queryCache.ts): returning to 劇本 or
  // switching back to 市集 paints the last list instantly, refreshed quietly.
  const marketplace = useCachedQuery<MarketplaceScript[]>(
    mainTab === 'marketplace' ? userKey('/marketplace', 'list', marketplaceSort, marketplaceCategory, debouncedMarketplaceQuery, showAdultScripts ? '18' : 'safe') : null,
    () => apiService.getMarketplaceScripts({
      sort: marketplaceSort,
      category: marketplaceCategory === 'all' ? undefined : marketplaceCategory,
      q: debouncedMarketplaceQuery || undefined,
      limit: 60,
    }),
  );
  const marketplaceScripts = marketplace.data ?? EMPTY_MARKET;
  const marketplaceLoading = marketplace.loading && mainTab === 'marketplace';
  const loadMarketplace = marketplace.refetch;
  useEffect(() => {
    if (!marketplace.error) return;
    showNotification({
      type: 'error',
      title: tr('無法載入創作市集', 'Couldn\'t load the creator marketplace'),
      message: marketplace.error.message || tr('請稍後再試', 'Please try again in a moment'),
      duration: 4000,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marketplace.error]);

  // Quiet on failure — the section just stays empty.
  const favorited = useCachedQuery<MarketplaceScript[]>(userKey('/marketplace', 'favorites', showAdultScripts ? '18' : 'safe'), () => apiService.getFavoritedMarketplaceScripts());
  const favoritedMarketplace = favorited.data ?? EMPTY_MARKET;
  const loadFavoritedMarketplace = favorited.refetch;
  // Re-check when the favorites set changes (not on mount — the hook loads).
  const favIdsMounted = useRef(false);
  useEffect(() => {
    if (!favIdsMounted.current) { favIdsMounted.current = true; return; }
    void loadFavoritedMarketplace();
  }, [loadFavoritedMarketplace, favoriteScriptIds]);

  useScrollLock(showScriptModal && !!selectedScript);

  // Photos available for the open script's lightbox: the full series when set,
  // else the single cover image (legacy scripts / built-ins).
  const lightboxPhotos: string[] = selectedScript
    ? (selectedScript.photos && selectedScript.photos.length > 0
        ? selectedScript.photos
        : selectedScript.image
        ? [selectedScript.image]
        : [])
    : [];

  const showLightboxAt = useCallback((index: number) => {
    setLightboxIndex(index);
    setLightboxOpen(true);
  }, []);

  useEffect(() => {
    if (!lightboxOpen) return;
    const count = lightboxPhotos.length;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxOpen(false);
      else if (e.key === 'ArrowRight' && count > 1) setLightboxIndex((i) => (i + 1) % count);
      else if (e.key === 'ArrowLeft' && count > 1) setLightboxIndex((i) => (i - 1 + count) % count);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxOpen, lightboxPhotos.length]);

  // Reset the in-modal photo index when a different script's modal opens, and
  // keep it in sync while the lightbox is open so closing returns to the same
  // photo in the preview.
  useEffect(() => { setModalPhotoIndex(0); }, [selectedScript?.id, showScriptModal]);
  useEffect(() => { if (lightboxOpen) setModalPhotoIndex(lightboxIndex); }, [lightboxOpen, lightboxIndex]);

  const onPhotoTouchStart = (e: React.TouchEvent) => { photoTouchX.current = e.changedTouches[0].clientX; };
  // Swipe left → next, right → prev. `apply` gets the direction (+1/-1).
  const onPhotoSwipeEnd = (e: React.TouchEvent, apply: (dir: 1 | -1) => void) => {
    const start = photoTouchX.current;
    photoTouchX.current = null;
    if (start == null || lightboxPhotos.length < 2) return;
    const dx = e.changedTouches[0].clientX - start;
    if (dx <= -40) apply(1);
    else if (dx >= 40) apply(-1);
  };
  const stepModalPhoto = (dir: 1 | -1) =>
    setModalPhotoIndex((i) => (i + dir + lightboxPhotos.length) % lightboxPhotos.length);
  const stepLightbox = (dir: 1 | -1) =>
    setLightboxIndex((i) => (i + dir + lightboxPhotos.length) % lightboxPhotos.length);

  const handleViewScript = useCallback((script: RoleplayScript) => {
    const parsedScript = parseScriptContent(script.script);
    setSelectedScript({ ...script, script: parsedScript });
    setHasBegun(false);
    setShowScriptModal(true);
  }, [parseScriptContent, setShowScriptModal]);

  useEffect(() => {
    if (!initialScriptTitle) return;
    const match = [...defaultRoleplayScripts, ...customScripts].find(
      (s) => s.title === initialScriptTitle
    );
    if (match) {
      handleViewScript(match);
      onInitialScriptConsumed?.();
      return;
    }
    // Not in the couple's library — an invitation can name a 創作市集 script
    // the sender picked straight from the marketplace. Open its detail there.
    let cancelled = false;
    apiService
      .getMarketplaceScripts({ q: initialScriptTitle.slice(0, 100), limit: 20 })
      .then((list) => list.find((m) => m.title === initialScriptTitle) ?? null)
      .catch(() => null)
      .then((hit) => {
        if (cancelled) return;
        if (hit) {
          setMainTab('marketplace');
          setMarketplaceDetailId(hit.id);
          onInitialScriptConsumed?.();
          return;
        }
        // Custom scripts may still be loading (e.g. an email deep link opened
        // this view right after login). Keep the title pending — this effect
        // re-runs when customScripts arrive — instead of warning prematurely.
        if (customScripts.length === 0) return;
        showNotification({
          type: 'warning',
          title: tr('找不到劇本', 'Script not found'),
          message: tr(
            `「${initialScriptTitle}」可能已被刪除、改名，或是 18+ 劇本（到右上角個人選單打開「顯示 18+ 劇本」）`,
            `"${initialScriptTitle}" may have been deleted or renamed, or it's an 18+ script (turn on "Show 18+ scripts" in the profile menu)`,
          ),
          duration: 5000,
        });
        onInitialScriptConsumed?.();
      });
    return () => {
      cancelled = true;
    };
  }, [initialScriptTitle, defaultRoleplayScripts, customScripts, handleViewScript, showNotification, onInitialScriptConsumed, setMarketplaceDetailId]);

  const recordRoleplay = useCallback((script: RoleplayScript) => {
    const time = new Date().toLocaleTimeString(dateLocale(), {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: tz,
    });
    addIntimateRecord(
      formatYmdInTz(new Date(), tz),
      time,
      '🔥',
      tr(`使用角色扮演劇本：${script.title}`, `Used role-play script: ${script.title}`),
      undefined,
      script.scenario,
      script.duration || tr('15-30分鐘', '15–30 min'),
      tr('私人空間', 'Private space'),
      script.title,
      'roleplay'
    );
  }, [addIntimateRecord, tz]);

  const handleBeginRoleplay = useCallback(() => {
    if (!selectedScript) return;
    recordRoleplay(selectedScript);
    setHasBegun(true);
  }, [selectedScript, recordRoleplay]);

  const handleQuickPlay = useCallback((script: RoleplayScript) => {
    recordRoleplay(script);
    showNotification({
      type: 'success',
      title: tr('已開始扮演', 'Role play started'),
      message: tr(`已將「${script.title}」記入今晚的愛情日曆`, `Added "${script.title}" to tonight's love calendar`),
      duration: 4000,
    });
  }, [recordRoleplay, showNotification]);

  const closeModal = useCallback(() => {
    setShowScriptModal(false);
    setHasBegun(false);
    setLightboxOpen(false);
  }, [setShowScriptModal]);

  // Email the script to the partner to spark their interest. The backend
  // returns a clear message for every outcome (shared / unpaired / opted out),
  // so we surface it directly and pick the toast tone from `success`.
  const handleShareScript = useCallback(async (script: RoleplayScript) => {
    if (sharingId) return;
    setSharingId(script.id);
    try {
      const result = await apiService.shareCustomScript(script.id);
      showNotification({
        type: result?.success ? 'success' : 'info',
        title: result?.success ? tr('已分享給伴侶', 'Shared with your partner') : tr('尚未分享', 'Not shared yet'),
        message: result?.message || tr('已將劇本分享到伴侶的信箱。', 'The script was shared to your partner\'s inbox.'),
        duration: 5000,
      });
    } catch (error) {
      showNotification({
        type: 'error',
        title: tr('分享失敗', 'Couldn\'t share'),
        message: (error as Error)?.message || tr('無法分享劇本，請稍後再試。', 'Couldn\'t share the script. Please try again in a moment.'),
        duration: 5000,
      });
    } finally {
      setSharingId(null);
    }
  }, [sharingId, showNotification]);

  // A custom script counts as "new" for 7 days after creation, so the couple
  // notices freshly added scripts at a glance.
  const isRecentlyCreated = (createdAt?: string) => {
    if (!createdAt) return false;
    const t = new Date(createdAt).getTime();
    if (Number.isNaN(t)) return false;
    return Date.now() - t < 7 * 24 * 60 * 60 * 1000;
  };

  const allScripts = [...defaultRoleplayScripts, ...customScripts];

  // Unified 我的劇本 list: one chip filter (all / category / 我的最愛 / 自訂)
  // plus a free-text search over title / scenario / tags.
  const mineBase =
    roleplayFilter === 'all' ? allScripts
    : roleplayFilter === 'favorites' ? allScripts.filter(s => favoriteScriptIds.has(s.id))
    : roleplayFilter === 'custom' ? customScripts
    : allScripts.filter(s => s.category === roleplayFilter);
  const mineQ = mineQuery.trim().toLowerCase();
  const mineSearched = mineQ
    ? mineBase.filter((s) =>
        s.title?.toLowerCase().includes(mineQ) ||
        s.scenario?.toLowerCase().includes(mineQ) ||
        s.location?.toLowerCase().includes(mineQ) ||
        (s.tags || []).some((t) => t.toLowerCase().includes(mineQ)))
    : mineBase;
  const mineTagged = activeTag
    ? mineSearched.filter((s) => (s.tags || []).includes(activeTag))
    : mineSearched;
  const mineList = activeLocation
    ? mineTagged.filter((s) => s.location === activeLocation)
    : mineTagged;

  // Distinct tags across all scripts (for the 查看所有標籤 filter panel).
  const allTags = [...new Set(allScripts.flatMap((s) => s.tags || []))]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));

  // Distinct scenario locations (場景地點) across all scripts, for the
  // location chip row shown alongside the tag panel.
  const allLocations = [...new Set(allScripts.map((s) => s.location).filter((l): l is string => !!l))]
    .sort((a, b) => a.localeCompare(b));

  // Convert marketplace data shape into the RoleplayScript the play/view
  // handlers expect. Keeps recordRoleplay logic single-sourced.
  const marketplaceToRoleplay = (m: MarketplaceScript): RoleplayScript => ({
    id: m.id,
    title: m.title,
    category: m.category,
    scenario: m.scenario,
    location: m.location,
    productCode: m.productCode,
    trailerUrl: m.trailerUrl,
    image: m.thumbnailUrl ?? undefined,
    script: m.script,
    isCustom: true,
    isPublic: m.isPublic,
    createdBy: m.authorId,
    createdAt: m.createdAt,
    tags: m.tags,
    duration: m.duration,
  });

  const handleMarketplacePlay = useCallback((m: MarketplaceScript) => {
    const rp = marketplaceToRoleplay(m);
    setMarketplaceDetailId(null);
    handleQuickPlay(rp);
  }, [handleQuickPlay, setMarketplaceDetailId]);

  const FavoriteButton: React.FC<{ scriptId: string; className?: string }> = ({ scriptId, className = '' }) => {
    const isFav = favoriteScriptIds.has(scriptId);
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onToggleFavorite(scriptId);
        }}
        data-testid={`script-favorite-toggle-${scriptId}`}
        aria-label={isFav ? tr('取消最愛', 'Remove from favorites') : tr('加入最愛', 'Add to favorites')}
        aria-pressed={isFav}
        className={`inline-flex items-center justify-center rounded-full transition-colors ${className}`}
      >
        <Heart
          className={`w-4 h-4 transition-colors ${isFav ? 'fill-petal-rose-deep text-petal-rose-deep' : 'text-petal-muted hover:text-petal-rose-deep'}`}
          strokeWidth={1.5}
        />
      </button>
    );
  };

  // Renders either the real thumbnail, or the editorial placeholder if image
  // is missing / fails to load. `fit` controls the <img> object-fit. We default
  // to 'contain' so the full image is always visible — never crop images (see
  // CLAUDE.md). The slot background (bg-petal-cream-2) shows behind contained
  // images that don't match the slot's aspect ratio.
  // `variant: 'card'` (default) loads the small thumbnail when one exists; the
  // detail modal passes 'full'. Card images are lazy so an off-screen grid
  // doesn't compete with what the user is looking at.
  const renderThumb = (script: RoleplayScript, className: string, fit: 'cover' | 'contain' = 'contain', variant: 'card' | 'full' = 'card') => {
    if (!script.image) {
      return <ScriptThumbPlaceholder category={script.category} title={script.title} className={className} />;
    }
    const fitClass = fit === 'contain' ? 'object-contain' : 'object-cover';
    // A video cover plays as a "living" cover: muted + looped + autoplay so it
    // reads as an animated thumbnail; playsInline keeps it inline on iOS.
    if (isVideoUrl(script.image)) {
      return (
        <>
          <video
            src={script.image}
            className={`${className} ${fitClass}`}
            autoPlay
            muted
            loop
            playsInline
            data-testid="script-thumb-video"
            onError={(e) => {
              e.currentTarget.style.display = 'none';
              (e.currentTarget.nextElementSibling as HTMLElement)!.style.display = 'flex';
            }}
          />
          <div className={`hidden ${className}`}>
            <ScriptThumbPlaceholder category={script.category} title={script.title} />
          </div>
        </>
      );
    }
    const full = script.image;
    const thumb = variant === 'card' ? thumbSrc(full) : null;
    return (
      <>
        <img
          src={thumb ?? full}
          alt={script.title}
          loading={variant === 'card' ? 'lazy' : undefined}
          decoding="async"
          className={`${className} ${fitClass}`}
          onError={(e) => {
            // No thumbnail for this cover (uploaded before thumbnails existed)
            // → fall back to the full image before giving up.
            if (thumb && e.currentTarget.getAttribute('src') !== full) {
              e.currentTarget.setAttribute('src', full);
              return;
            }
            e.currentTarget.style.display = 'none';
            (e.currentTarget.nextElementSibling as HTMLElement)!.style.display = 'flex';
          }}
        />
        <div className={`hidden ${className}`}>
          <ScriptThumbPlaceholder category={script.category} title={script.title} />
        </div>
      </>
    );
  };

  // Compact text-only row used when viewMode === 'list'. Renders the category emoji
  // as a left-edge marker (no images per the user spec), title + scenario truncated
  // to keep many scripts visible at once, and an actions slot on the right.
  const renderScriptListRow = (opts: {
    key: React.Key;
    testId?: string;
    script: RoleplayScript;
    badge?: React.ReactNode;
    metaLine?: React.ReactNode;
    actions?: React.ReactNode;
    /** Opens the script — the whole row is the tap target (no 查看 button). */
    onClick?: () => void;
    openTestId?: string;
  }) => {
    const meta = CATEGORY_META[opts.script.category];
    return (
      <div
        key={opts.key}
        data-testid={opts.testId}
        className="relative flex items-center gap-3 px-3.5 py-3 bg-white border border-petal-rule rounded-lg shadow-sm hover:border-petal-rose transition-colors"
      >
        {opts.onClick && (
          <button
            type="button"
            onClick={opts.onClick}
            data-testid={opts.openTestId}
            aria-label={tr(`查看 ${opts.script.title}`, `View ${opts.script.title}`)}
            className="absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-petal-rose"
          />
        )}
        <span className="w-10 h-10 inline-flex items-center justify-center text-2xl flex-shrink-0" aria-hidden>
          {meta?.emoji}
        </span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h4 className="font-display text-base font-medium tracking-tight text-petal-ink truncate">
              {opts.script.title}
            </h4>
            {opts.badge}
          </div>
          <p className="font-body text-xs text-petal-ink-soft truncate">
            {opts.script.scenario}
          </p>
          {opts.metaLine}
        </div>
        {opts.actions && (
          <div
            className="relative z-10 flex items-center gap-1.5 flex-shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            {opts.actions}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {mainTab !== 'games' && (
      <div>
        <div className="font-body text-xs text-petal-muted mb-2" data-testid="roleplay-breadcrumb">
          {tr('角色扮演劇本', 'Role-play scripts')}
          <span className="mx-1.5 text-petal-rule" aria-hidden>/</span>
          <span className="text-petal-ink-soft">{mainTab === 'marketplace' ? tr('創作市集', 'Creator marketplace') : tr('我的劇本', 'My scripts')}</span>
        </div>
        <h2 className="font-display text-3xl md:text-5xl font-light tracking-tight text-petal-ink leading-[1.1] md:leading-[1.05] mb-2">
          {tr('角色', 'Role')}<em className="not-italic font-light italic text-pink-600">{tr('扮演', ' play')}</em>{tr('劇本', ' scripts')}
        </h2>
        <p className="font-display italic font-light text-base text-petal-muted">
          {tr('點燃激情，重溫浪漫', 'Spark passion, relive romance')}
        </p>
      </div>
      )}

      {/* Main tabs — My Scripts / Marketplace / Games as one horizontally
          scrolling capsule row (labels never wrap). */}
      <div className="no-scrollbar flex items-center gap-2 -mx-1 px-1 overflow-x-auto" role="tablist">
        {([
          { id: 'mine' as const, label: tr('我的劇本', 'My scripts'), icon: <FileText className="w-3.5 h-3.5" strokeWidth={1.5} /> },
          { id: 'marketplace' as const, label: tr('創作市集', 'Creator marketplace'), icon: <Store className="w-3.5 h-3.5" strokeWidth={1.5} /> },
          ...(renderGames ? [{ id: 'games' as const, label: tr('情趣遊戲', 'Playful games'), icon: <Gamepad2 className="w-3.5 h-3.5" strokeWidth={1.5} /> }] : []),
        ]).map((t) => {
          const isActive = mainTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setMainTab(t.id)}
              data-testid={`roleplay-tab-${t.id}`}
              className={`shrink-0 px-4 py-1.5 rounded-full border font-body text-sm whitespace-nowrap transition-colors inline-flex items-center gap-1.5 ${
                isActive
                  ? 'bg-petal-ink text-petal-cream border-petal-ink font-medium'
                  : 'bg-transparent text-petal-ink-soft border-petal-rule hover:border-petal-ink hover:text-petal-ink'
              }`}
            >
              {t.icon}
              {t.label}
            </button>
          );
        })}
      </div>

      {mainTab === 'mine' && (
      <div>
        {/* Top controls — upload (moved to the top), search, and view toggle. */}
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <button
            onClick={() => setShowScriptUploadModal(true)}
            data-testid="script-upload-button"
            className="bg-petal-ink text-petal-cream px-4 py-2 rounded-full font-body text-sm hover:bg-pink-700 transition-colors flex items-center gap-1.5 flex-shrink-0"
          >
            <Plus className="w-4 h-4" strokeWidth={1.5} />
            <span>{tr('上傳劇本', 'Upload script')}</span>
          </button>
          <div className="relative flex-1 min-w-[160px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-petal-muted" strokeWidth={1.5} />
            <input
              type="text"
              value={mineQuery}
              onChange={(e) => setMineQuery(e.target.value)}
              data-testid="custom-script-search"
              placeholder={tr("搜尋劇本（標題、情境、標籤）", 'Search scripts (title, scenario, tags)')}
              className="w-full bg-white border border-petal-rule rounded-full pl-9 pr-9 py-2 font-body text-sm text-petal-ink placeholder:text-petal-muted focus:outline-none focus:border-petal-rose"
            />
            {mineQuery && (
              <button
                onClick={() => setMineQuery('')}
                data-testid="custom-script-search-clear"
                aria-label={tr("清除搜尋", 'Clear search')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-petal-muted hover:text-petal-ink"
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
              </button>
            )}
          </div>
          <ViewToggle mode={mineView} setMode={setMineView} idPrefix="roleplay-mine" />
        </div>

        {/* Filter chips — all / categories / 我的最愛 / 自訂, plus a 查看所有標籤
            toggle that reveals user tags as extra filters (they can be many). */}
        <div className="mb-6">
          <div className="flex flex-wrap gap-1.5" data-testid="roleplay-filter-chips">
            {[
              { id: 'all', label: tr('所有', 'All'), icon: '🌟' },
              { id: 'romantic', label: tr('浪漫', 'Romantic'), icon: '💕' },
              { id: 'adventurous', label: tr('冒險', 'Adventurous'), icon: '🔥' },
              { id: 'school', label: tr('校園', 'School'), icon: '🏫' },
              { id: 'bold', label: tr('大膽', 'Bold'), icon: '🧨' },
              { id: 'favorites', label: tr('我的最愛', 'My favorites'), icon: '♥' },
              { id: 'custom', label: tr('自訂', 'Custom'), icon: '📄' },
            ].map(f => {
              const isActive = roleplayFilter === f.id;
              return (
                <button
                  key={f.id}
                  onClick={() => setRoleplayFilter(f.id)}
                  data-testid={`roleplay-filter-${f.id}`}
                  className={`flex items-center space-x-1.5 px-3 sm:px-3.5 py-1.5 rounded-full transition-colors border min-h-[36px] ${
                    isActive
                      ? 'bg-petal-ink text-petal-cream border-petal-ink'
                      : 'bg-transparent text-petal-ink-soft border-petal-rule hover:border-petal-ink hover:text-petal-ink'
                  }`}
                >
                  <span className="text-xs opacity-75 saturate-75">{f.icon}</span>
                  <span className="font-body text-[13px] font-medium">{f.label}</span>
                </button>
              );
            })}
            {allTags.length > 0 && (
              <button
                onClick={() => setShowAllTags((v) => !v)}
                data-testid="roleplay-tags-toggle"
                aria-expanded={showAllTags}
                className={`flex items-center gap-1 px-3 sm:px-3.5 py-1.5 rounded-full transition-colors border min-h-[36px] font-body text-[13px] font-medium ${
                  activeTag
                    ? 'bg-petal-rose-deep text-petal-cream border-petal-rose-deep'
                    : 'bg-transparent text-petal-ink-soft border-petal-rule hover:border-petal-ink hover:text-petal-ink'
                }`}
              >
                {activeTag ? `#${activeTag}` : tr('查看所有標籤', 'See all tags')}
                <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showAllTags ? '' : '-rotate-90'}`} strokeWidth={1.5} />
              </button>
            )}
            {allLocations.length > 0 && (
              <button
                onClick={() => setShowAllLocations((v) => !v)}
                data-testid="roleplay-locations-toggle"
                aria-expanded={showAllLocations}
                className={`flex items-center gap-1 px-3 sm:px-3.5 py-1.5 rounded-full transition-colors border min-h-[36px] font-body text-[13px] font-medium max-w-full ${
                  activeLocation
                    ? 'bg-petal-rose-deep text-petal-cream border-petal-rose-deep'
                    : 'bg-transparent text-petal-ink-soft border-petal-rule hover:border-petal-ink hover:text-petal-ink'
                }`}
              >
                <span className="truncate">{activeLocation ? `📍 ${activeLocation}` : tr(`📍 地點（${allLocations.length}）`, `📍 Locations (${allLocations.length})`)}</span>
                <ChevronDown className={`w-3.5 h-3.5 flex-shrink-0 transition-transform ${showAllLocations ? '' : '-rotate-90'}`} strokeWidth={1.5} />
              </button>
            )}
          </div>

          {/* Active tag pill (when the panel is collapsed) — quick clear. */}
          {((activeTag && !showAllTags) || (activeLocation && !showAllLocations)) && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {activeTag && !showAllTags && (
                <button
                  onClick={() => setActiveTag(null)}
                  data-testid="roleplay-tag-clear"
                  className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-petal-rose-deep text-petal-cream text-xs font-body"
                >
                  #{activeTag}
                  <X className="w-3 h-3" strokeWidth={1.5} />
                </button>
              )}
              {activeLocation && !showAllLocations && (
                <button
                  onClick={() => setActiveLocation(null)}
                  data-testid="roleplay-location-clear"
                  aria-label={tr(`清除地點篩選：${activeLocation}`, `Clear location filter: ${activeLocation}`)}
                  className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-petal-rose-deep text-petal-cream text-xs font-body"
                >
                  📍 {activeLocation}
                  <X className="w-3 h-3" strokeWidth={1.5} />
                </button>
              )}
            </div>
          )}

          {/* Expandable tag panel — click a tag to filter; click again to clear. */}
          {showAllTags && (
            <div className="mt-3 flex flex-wrap gap-1.5 p-3 rounded-md border border-petal-rule bg-petal-cream-2/40" data-testid="roleplay-tags-panel">
              {allTags.map((tag) => {
                const active = activeTag === tag;
                return (
                  <button
                    key={tag}
                    onClick={() => setActiveTag(active ? null : tag)}
                    data-testid="roleplay-tag-chip"
                    className={`px-2.5 py-1 rounded-full border text-xs font-body transition-colors ${
                      active
                        ? 'bg-petal-ink text-petal-cream border-petal-ink'
                        : 'bg-white text-petal-ink-soft border-petal-rule hover:border-petal-ink hover:text-petal-ink'
                    }`}
                  >
                    #{tag}
                  </button>
                );
              })}
            </div>
          )}

          {/* Scenario-location panel (場景地點) — collapsed behind the 📍 toggle.
              Picking a location filters and folds the panel back up; click
              the active chip again to clear. */}
          {showAllLocations && allLocations.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5 p-3 rounded-md border border-petal-rule bg-petal-cream-2/40" data-testid="roleplay-location-chips">
              {allLocations.map((loc) => {
                const active = activeLocation === loc;
                return (
                  <button
                    key={loc}
                    onClick={() => {
                      setActiveLocation(active ? null : loc);
                      if (!active) setShowAllLocations(false);
                    }}
                    data-testid={`roleplay-location-chip-${loc}`}
                    className={`px-2.5 py-1 rounded-full border text-xs font-body transition-colors ${
                      active
                        ? 'bg-petal-ink text-petal-cream border-petal-ink'
                        : 'bg-white text-petal-ink-soft border-petal-rule hover:border-petal-ink hover:text-petal-ink'
                    }`}
                  >
                    {loc}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Unified script list — filtered by the active chip + search. Custom
            scripts keep 編輯/分享/查看/開始; default scripts keep 查看/開始. Both
            grid and list views are preserved. */}
        {mineList.length === 0 ? (
          <p data-testid="roleplay-empty" className="font-display italic font-light text-sm text-petal-muted text-center py-10">
            {mineQuery
              ? tr(`找不到符合「${mineQuery}」的劇本。`, `No scripts match "${mineQuery}".`)
              : roleplayFilter === 'custom'
                ? tr('還沒有自訂劇本，點擊上方「上傳劇本」開始創作。', 'No custom scripts yet. Tap "Upload script" above to create one.')
                : roleplayFilter === 'favorites'
                  ? tr('還沒有最愛的劇本，點擊卡片上的愛心加入最愛。', 'No favorite scripts yet. Tap the heart on a card to add it.')
                  : tr('沒有符合的劇本。', 'No matching scripts.')}
          </p>
        ) : mineView === 'grid' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {mineList.map((script, index) => (
              <div
                key={script.id ?? index}
                data-testid={script.isCustom ? `script-card-custom-${script.id}` : undefined}
                className="relative bg-white border border-petal-rule rounded-md p-4 hover:border-petal-rose transition-colors"
              >
                {/* The whole card opens the script — no separate 查看 button. */}
                <button
                  type="button"
                  onClick={() => handleViewScript(script)}
                  data-testid={script.isCustom ? `script-card-custom-view-button-${script.id}` : `script-list-view-button-${index}`}
                  aria-label={tr(`查看 ${script.title}`, `View ${script.title}`)}
                  className="absolute inset-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-petal-rose"
                />
                <div className="flex items-start gap-3 sm:gap-4">
                  <div className="w-24 h-24 sm:w-28 sm:h-28 md:w-36 md:h-36 rounded-md flex-shrink-0 overflow-hidden border border-petal-rule bg-petal-cream-2">
                    {renderThumb(script, 'w-full h-full')}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <h4 className="font-display text-base font-medium tracking-tight text-petal-ink truncate">{script.title}</h4>
                        <span className="flex-shrink-0 font-body text-[10px] uppercase tracking-[0.1em] px-2 py-0.5 rounded-full border border-petal-rule text-petal-muted">
                          {CATEGORY_META[script.category]?.label ?? script.category}
                        </span>
                        {script.isCustom && (
                          <span data-testid="script-card-custom-badge" className="flex-shrink-0 font-body text-[10px] uppercase tracking-[0.1em] px-2 py-0.5 rounded-full border border-petal-rose-soft bg-petal-rose-soft/40 text-petal-rose-deep">{tr('自訂', 'Custom')}</span>
                        )}
                        {script.isCustom && isRecentlyCreated(script.createdAt) && (
                          <span data-testid={`script-new-badge-${script.id}`} className="flex-shrink-0 px-1.5 py-0.5 font-body text-[10px] font-medium uppercase tracking-[0.1em] rounded-full bg-petal-rose-deep text-petal-cream">New</span>
                        )}
                      </div>
                      <FavoriteButton scriptId={script.id} className="relative z-10 flex-shrink-0 w-7 h-7 hover:bg-petal-cream-2" />
                    </div>
                    <p className="font-body text-sm text-petal-ink-soft mt-1 leading-relaxed line-clamp-2">{script.scenario}</p>
                    {script.isCustom && script.createdAt && (
                      <p data-testid={`script-created-date-${script.id}`} className="font-body text-[11px] text-petal-muted mt-1">
                        {tr('建立於', 'Created')} {formatDate(script.createdAt, tz, { year: 'numeric', month: 'numeric', day: 'numeric', withWeekday: false })}
                      </p>
                    )}
                  </div>
                </div>
                {script.isCustom && (
                <div className="flex items-center justify-end flex-wrap gap-1.5 mt-3">
                  {onEditScript && (
                    <button
                      onClick={() => onEditScript(script)}
                      data-testid={`script-edit-button-${script.id}`}
                      className="relative z-10 border border-petal-rule text-petal-ink-soft hover:border-petal-ink hover:text-petal-ink px-3 py-1 rounded-full font-body text-xs transition-colors"
                      aria-label={tr(`編輯 ${script.title}`, `Edit ${script.title}`)}
                    >
                      <Pencil className="w-3 h-3 inline mr-1" strokeWidth={1.5} />
                      {tr('編輯', 'Edit')}
                    </button>
                  )}
                  <button
                    onClick={() => handleShareScript(script)}
                    disabled={sharingId === script.id}
                    data-testid={`script-card-custom-share-button-${script.id}`}
                    className="relative z-10 border border-petal-rule text-petal-ink-soft hover:border-petal-ink hover:text-petal-ink px-3 py-1 rounded-full font-body text-xs transition-colors disabled:opacity-50"
                    aria-label={tr(`分享 ${script.title} 給伴侶`, `Share ${script.title} with your partner`)}
                  >
                    <Share2 className="w-3 h-3 inline mr-1" strokeWidth={1.5} />
                    {sharingId === script.id ? tr('分享中', 'Sharing') : tr('分享', 'Share')}
                  </button>
                </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {mineList.map((script, index) =>
              renderScriptListRow({
                key: script.id ?? index,
                testId: script.isCustom ? `script-card-custom-${script.id}` : undefined,
                script,
                onClick: () => handleViewScript(script),
                openTestId: script.isCustom ? `script-card-custom-view-button-${script.id}` : `script-list-view-button-${index}`,
                badge: (
                  <>
                    <span className="font-body text-[10px] uppercase tracking-[0.1em] px-2 py-0.5 rounded-full border border-petal-rule text-petal-muted flex-shrink-0">
                      {CATEGORY_META[script.category]?.label ?? script.category}
                    </span>
                    {script.isCustom && (
                      <span data-testid="script-card-custom-badge" className="font-body text-[10px] uppercase tracking-[0.1em] px-2 py-0.5 rounded-full border border-petal-rose-soft bg-petal-rose-soft/40 text-petal-rose-deep flex-shrink-0">{tr('自訂', 'Custom')}</span>
                    )}
                    {script.isCustom && isRecentlyCreated(script.createdAt) && (
                      <span data-testid={`script-new-badge-${script.id}`} className="px-1.5 py-0.5 font-body text-[10px] font-medium uppercase tracking-[0.1em] rounded-full bg-petal-rose-deep text-petal-cream flex-shrink-0">New</span>
                    )}
                  </>
                ),
                actions: (
                  <>
                    <span className="hidden sm:inline-flex">
                      <FavoriteButton scriptId={script.id} className="w-7 h-7 hover:bg-petal-cream-2" />
                    </span>
                    {script.isCustom && onEditScript && (
                      <button
                        onClick={() => onEditScript(script)}
                        data-testid={`script-edit-button-${script.id}`}
                        className="hidden sm:inline-flex border border-petal-rule text-petal-ink-soft hover:border-petal-ink hover:text-petal-ink px-3 py-1 rounded-full font-body text-xs transition-colors"
                        aria-label={tr(`編輯 ${script.title}`, `Edit ${script.title}`)}
                      >
                        <Pencil className="w-3 h-3 inline mr-1" strokeWidth={1.5} />
                        {tr('編輯', 'Edit')}
                      </button>
                    )}
                    {script.isCustom && (
                      <button
                        onClick={() => handleShareScript(script)}
                        disabled={sharingId === script.id}
                        data-testid={`script-card-custom-share-button-${script.id}`}
                        className="hidden sm:inline-flex border border-petal-rule text-petal-ink-soft hover:border-petal-ink hover:text-petal-ink px-3 py-1 rounded-full font-body text-xs transition-colors disabled:opacity-50"
                        aria-label={tr(`分享 ${script.title} 給伴侶`, `Share ${script.title} with your partner`)}
                      >
                        <Share2 className="w-3 h-3 inline mr-1" strokeWidth={1.5} />
                        {sharingId === script.id ? tr('分享中', 'Sharing') : tr('分享', 'Share')}
                      </button>
                    )}
                  </>
                ),
              })
            )}
          </div>
        )}

        {/* Favorited from Marketplace — collapsed by default (can hold many). */}
        {favoritedMarketplace.length > 0 && (
          <div ref={collectionRef} className="mb-10 scroll-mt-20" data-testid="roleplay-marketplace-favorites-section">
            <div className="flex items-center justify-between gap-2 mb-6">
              <button
                type="button"
                onClick={() => setCollectionOpen((o) => !o)}
                data-testid="roleplay-collection-toggle"
                aria-expanded={collectionOpen}
                className="flex items-center min-w-0 group"
              >
                <ChevronDown
                  className={`w-5 h-5 mr-1 text-petal-muted flex-shrink-0 transition-transform ${collectionOpen ? '' : '-rotate-90'}`}
                  strokeWidth={1.5}
                />
                <Heart className="w-4 h-4 mr-2 text-petal-rose-deep fill-petal-rose-deep flex-shrink-0" strokeWidth={1.5} />
                <h3 className="font-display text-2xl font-medium tracking-tight text-petal-ink truncate group-hover:text-petal-rose-deep transition-colors">
                  {tr('收藏', 'Saved')}<em className="not-italic font-light italic text-pink-600 mx-1">{tr('劇本', ' scripts')}</em>
                  <span className="font-display italic font-light text-sm text-petal-muted ml-1">({favoritedMarketplace.length})</span>
                </h3>
              </button>
              {collectionOpen && (
                <ViewToggle mode={collectionView} setMode={setCollectionView} idPrefix="roleplay-collection" />
              )}
            </div>
            {!collectionOpen ? null : collectionView === 'grid' ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {favoritedMarketplace.map((m) => (
                  <div
                    key={m.id}
                    data-testid={`marketplace-favorite-card-${m.id}`}
                    className="bg-white border border-petal-rule rounded-md p-4 hover:border-petal-rose transition-colors cursor-pointer"
                    onClick={() => setMarketplaceDetailId(m.id)}
                  >
                    <div className="flex items-start gap-3">
                      <div className="w-14 h-14 rounded-md flex-shrink-0 overflow-hidden border border-petal-rule">
                        {renderThumb(marketplaceToRoleplay(m), 'w-full h-full')}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-start justify-between gap-2">
                          <h4 className="font-display text-base font-medium tracking-tight text-petal-ink truncate">{m.title}</h4>
                          {!m.isPublic && (
                            <span className="text-[10px] text-petal-muted italic flex-shrink-0">{tr('作者已停止分享', 'The author stopped sharing')}</span>
                          )}
                        </div>
                        <p className="font-body text-xs text-petal-muted mt-0.5">by {m.authorName}</p>
                        <p className="font-body text-sm text-petal-ink-soft mt-1 line-clamp-2 leading-relaxed">{m.scenario}</p>
                        <div className="mt-2 flex items-center justify-between">
                          <StarRating value={m.avgStars} count={m.ratingCount} showCount size={12} />
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); handleMarketplacePlay(m); }}
                              data-testid={`marketplace-favorite-play-${m.id}`}
                              className="bg-petal-rose-deep text-petal-cream px-3 py-1 rounded-full font-body text-xs hover:bg-pink-700 transition-colors"
                            >
                              {tr('開始', 'Start')}
                              <Play className="w-3 h-3 inline ml-1" strokeWidth={1.75} />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {favoritedMarketplace.map((m) =>
                  renderScriptListRow({
                    key: m.id,
                    testId: `marketplace-favorite-card-${m.id}`,
                    script: marketplaceToRoleplay(m),
                    onClick: () => setMarketplaceDetailId(m.id),
                    openTestId: `marketplace-favorite-view-${m.id}`,
                    metaLine: (
                      <div className="flex items-center gap-2 mt-0.5">
                        <span className="font-body text-[11px] text-petal-muted truncate">by {m.authorName}</span>
                        <StarRating value={m.avgStars} count={m.ratingCount} showCount size={11} />
                      </div>
                    ),
                    badge: !m.isPublic ? (
                      <span className="text-[10px] text-petal-muted italic flex-shrink-0">{tr('作者已停止分享', 'The author stopped sharing')}</span>
                    ) : undefined,
                    actions: (
                      <>
                        <span className="hidden sm:inline-flex">
                          <FavoriteButton scriptId={m.id} className="w-7 h-7 hover:bg-petal-cream-2" />
                        </span>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); handleMarketplacePlay(m); }}
                          data-testid={`marketplace-favorite-play-${m.id}`}
                          className="hidden sm:inline-flex bg-petal-rose-deep text-petal-cream px-3 py-1 rounded-full font-body text-xs hover:bg-pink-700 transition-colors"
                        >
                          {tr('開始', 'Start')}
                          <Play className="w-3 h-3 inline ml-1" strokeWidth={1.75} />
                        </button>
                      </>
                    ),
                  })
                )}
              </div>
            )}
          </div>
        )}

      </div>
      )}

      {mainTab === 'marketplace' && (
        <div data-testid="roleplay-marketplace-tab">
          {/* Sort + category on one row, then a full-width search whose right
              edge holds the filter icon (display mode / reset) — one compact
              control block instead of three wrapping rows. */}
          <div className="flex items-center gap-2 mb-3">
            <PetalSelect
              value={marketplaceSort}
              onChange={(v) => setMarketplaceSort(v as 'rating' | 'recent' | 'popular')}
              testId="marketplace-sort"
              optionTestIdPrefix="marketplace-sort"
              ariaLabel={tr("排序方式", 'Sort by')}
              icon={<ArrowDownWideNarrow className="w-3.5 h-3.5 text-petal-muted" strokeWidth={1.5} />}
              options={[
                { value: 'rating', label: tr('評分最高', 'Top rated') },
                { value: 'popular', label: tr('最熱門', 'Most popular') },
                { value: 'recent', label: tr('最新', 'Newest') },
              ]}
            />
            <PetalSelect
              value={marketplaceCategory}
              onChange={(v) => setMarketplaceCategory(v as typeof marketplaceCategory)}
              testId="marketplace-category"
              optionTestIdPrefix="marketplace-category"
              ariaLabel={tr("分類篩選", 'Filter by category')}
              icon={<Filter className="w-3.5 h-3.5 text-petal-muted" strokeWidth={1.5} />}
              options={[
                { value: 'all', label: tr('全部分類', 'All categories') },
                { value: 'romantic', label: tr('浪漫', 'Romantic') },
                { value: 'adventurous', label: tr('冒險', 'Adventurous') },
                { value: 'school', label: tr('校園', 'School') },
                { value: 'bold', label: tr('大膽', 'Bold') },
              ]}
            />
          </div>
          <div className="relative mb-5">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-petal-muted" strokeWidth={1.5} />
            <input
              type="search"
              value={marketplaceQuery}
              onChange={(e) => setMarketplaceQuery(e.target.value)}
              data-testid="marketplace-search"
              placeholder={tr("搜尋市集劇本…", 'Search marketplace scripts…')}
              aria-label={tr("搜尋市集劇本（標題、情境、地點）", 'Search marketplace scripts (title, scenario, location)')}
              className="w-full pl-9 pr-20 py-2.5 border border-petal-rule rounded-md focus:outline-none focus:border-petal-rose-deep font-body text-sm text-petal-ink bg-white [&::-webkit-search-cancel-button]:hidden"
            />
            <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
              {marketplaceQuery && (
                <button
                  type="button"
                  onClick={() => setMarketplaceQuery('')}
                  data-testid="marketplace-search-clear"
                  aria-label={tr("清除搜尋", 'Clear search')}
                  className="p-1.5 text-petal-muted hover:text-petal-ink"
                >
                  <X className="w-4 h-4" strokeWidth={1.5} />
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowMarketFilters((v) => !v)}
                data-testid="marketplace-filter-toggle"
                aria-label={tr("顯示與篩選選項", 'Display & filter options')}
                aria-expanded={showMarketFilters}
                className={`p-1.5 rounded-md transition-colors ${showMarketFilters ? 'text-petal-ink bg-petal-cream-2' : 'text-petal-ink-soft hover:text-petal-ink'}`}
              >
                <SlidersHorizontal className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </div>
            {showMarketFilters && (
              <div
                data-testid="marketplace-filter-panel"
                className="absolute right-0 top-full mt-1.5 z-20 w-60 bg-petal-cream border border-petal-rule rounded-md shadow-petal p-3 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-body text-xs text-petal-muted">{tr('顯示方式', 'Display')}</span>
                  <ViewToggle mode={marketplaceView} setMode={setMarketplaceView} idPrefix="roleplay-marketplace" />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setMarketplaceSort('rating');
                    setMarketplaceCategory('all');
                    setMarketplaceQuery('');
                    setShowMarketFilters(false);
                  }}
                  data-testid="marketplace-filter-reset"
                  className="w-full text-left font-body text-xs text-petal-rose-deep hover:text-petal-ink"
                >
                  {tr('重設排序、分類與搜尋', 'Reset sort, category and search')}
                </button>
              </div>
            )}
          </div>

          {marketplaceLoading ? (
            <p className="font-display italic font-light text-sm text-petal-muted text-center py-10">
              {tr('載入中…', 'Loading…')}
            </p>
          ) : marketplaceScripts.length === 0 ? (
            <p className="font-display italic font-light text-sm text-petal-muted text-center py-10">
              {debouncedMarketplaceQuery
                ? tr(`找不到符合「${debouncedMarketplaceQuery}」的公開劇本，換個關鍵字試試。`, `No public scripts match "${debouncedMarketplaceQuery}". Try another keyword.`)
                : tr('目前還沒有公開劇本，第一個發布的就是你！', 'No public scripts yet. Be the first to publish one!')}
            </p>
          ) : (
            marketplaceView === 'grid' ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4" data-testid="marketplace-grid">
                {marketplaceScripts.map((m) => (
                  <div
                    key={m.id}
                    data-testid={`marketplace-card-${m.id}`}
                    className="bg-white border border-petal-rule rounded-md p-4 hover:border-petal-rose transition-colors cursor-pointer flex flex-col"
                    onClick={() => setMarketplaceDetailId(m.id)}
                  >
                    <div className="relative aspect-video bg-petal-cream-2 rounded-md mb-3 overflow-hidden">
                      {renderThumb(marketplaceToRoleplay(m), 'w-full h-full', 'contain')}
                    </div>
                    <h4 className="font-display text-base font-medium tracking-tight text-petal-ink mb-1 truncate">
                      {m.title}
                    </h4>
                    <p className="font-body text-xs text-petal-muted mb-1.5">by {m.authorName}</p>
                    <p className="font-body text-sm text-petal-ink-soft mb-3 line-clamp-2 leading-relaxed flex-1">
                      {m.scenario}
                    </p>
                    <div className="flex items-center justify-between gap-2">
                      <StarRating value={m.avgStars} count={m.ratingCount} showCount size={13} />
                      <div className="flex items-center gap-1.5">
                        <FavoriteButton scriptId={m.id} className="w-7 h-7 hover:bg-petal-cream-2" />
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); handleMarketplacePlay(m); }}
                          data-testid={`marketplace-play-${m.id}`}
                          className="inline-flex items-center gap-1 bg-petal-rose-deep text-petal-cream pl-3.5 pr-3 py-1.5 rounded-full font-body text-sm hover:bg-pink-700 transition-colors"
                        >
                          {tr('開始', 'Start')}
                          <Play className="w-3.5 h-3.5" strokeWidth={1.75} />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex flex-col gap-3" data-testid="marketplace-grid">
                {marketplaceScripts.map((m) =>
                  renderScriptListRow({
                    key: m.id,
                    testId: `marketplace-card-${m.id}`,
                    script: marketplaceToRoleplay(m),
                    onClick: () => setMarketplaceDetailId(m.id),
                    metaLine: (
                      <div className="flex items-center gap-2 mt-0.5 min-w-0">
                        <span className="font-body text-xs text-petal-muted truncate">by {m.authorName}</span>
                        <StarRating value={m.avgStars} count={m.ratingCount} size={12} />
                      </div>
                    ),
                    actions: (
                      <>
                        <FavoriteButton scriptId={m.id} className="w-9 h-9 hover:bg-petal-cream-2" />
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); handleMarketplacePlay(m); }}
                          data-testid={`marketplace-play-${m.id}`}
                          className="inline-flex items-center gap-1 bg-petal-rose-deep text-petal-cream pl-3.5 pr-3 py-1.5 rounded-full font-body text-sm hover:bg-pink-700 transition-colors"
                        >
                          {tr('開始', 'Start')}
                          <Play className="w-3.5 h-3.5" strokeWidth={1.75} />
                        </button>
                      </>
                    ),
                  })
                )}
              </div>
            )
          )}
        </div>
      )}

      {mainTab === 'games' && renderGames && (
        <div data-testid="roleplay-tab-games-panel">
          {renderGames()}
        </div>
      )}

      {marketplaceDetailId && (
        <MarketplaceScriptDetail
          scriptId={marketplaceDetailId}
          onClose={() => setMarketplaceDetailId(null)}
          onPlay={(m) => handleMarketplacePlay(m)}
          onToggleFavorite={async (id) => {
            await onToggleFavorite(id);
            await loadFavoritedMarketplace();
          }}
          onUnpublish={onUnpublishScript ? async (id) => {
            await onUnpublishScript(id);
            // Reflect the new private state everywhere it was listed.
            await loadMarketplace();
            await loadFavoritedMarketplace();
          } : undefined}
          showNotification={showNotification}
          parseContent={parseScriptContent}
          onEnableAdultScripts={onEnableAdultScripts}
        />
      )}

      {/* Script Modal — view-only by default; record only on explicit 開始扮演 */}
      {showScriptModal && selectedScript && (
        <>
        <div
          data-testid="roleplay-modal"
          className="fixed inset-0 bg-petal-ink/40 backdrop-blur-sm flex items-center justify-center z-50 p-4"
          onClick={closeModal}
        >
          <div
            className="relative bg-petal-cream rounded-md shadow-petal max-w-4xl w-full max-h-[min(90vh,calc(100dvh-80px))] border border-petal-rule overflow-y-auto overscroll-contain"
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="relative aspect-video w-full bg-petal-cream-2 overflow-hidden border-b border-petal-rule"
              data-testid="roleplay-modal-thumb"
              onTouchStart={onPhotoTouchStart}
              onTouchEnd={(e) => onPhotoSwipeEnd(e, stepModalPhoto)}
            >
              {lightboxPhotos.length > 0 ? (
                isVideoUrl(lightboxPhotos[modalPhotoIndex]) ? (
                  <video
                    src={lightboxPhotos[modalPhotoIndex]}
                    onClick={() => showLightboxAt(modalPhotoIndex)}
                    className="w-full h-full object-contain cursor-zoom-in"
                    autoPlay
                    muted
                    loop
                    playsInline
                    data-testid="roleplay-modal-photo"
                  />
                ) : (
                  <img
                    src={lightboxPhotos[modalPhotoIndex]}
                    alt={`${selectedScript.title} ${modalPhotoIndex + 1}`}
                    onClick={() => showLightboxAt(modalPhotoIndex)}
                    className="w-full h-full object-contain cursor-zoom-in"
                    data-testid="roleplay-modal-photo"
                  />
                )
              ) : (
                renderThumb(selectedScript, 'w-full h-full', 'contain', 'full')
              )}
              {lightboxPhotos.length > 1 && (
                <>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); stepModalPhoto(-1); }}
                    data-testid="roleplay-modal-photo-prev"
                    aria-label={tr("上一張", 'Previous')}
                    className="absolute left-2 top-1/2 -translate-y-1/2 w-9 h-9 inline-flex items-center justify-center rounded-full bg-white/80 backdrop-blur-sm border border-petal-rule shadow-sm text-petal-ink hover:bg-white transition-colors"
                  >
                    <ChevronLeft className="w-5 h-5" strokeWidth={1.5} />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); stepModalPhoto(1); }}
                    data-testid="roleplay-modal-photo-next"
                    aria-label={tr("下一張", 'Next')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 w-9 h-9 inline-flex items-center justify-center rounded-full bg-white/80 backdrop-blur-sm border border-petal-rule shadow-sm text-petal-ink hover:bg-white transition-colors"
                  >
                    <ChevronRight className="w-5 h-5" strokeWidth={1.5} />
                  </button>
                  <span
                    className="absolute bottom-3 right-3 px-2 py-0.5 rounded-full bg-petal-ink/70 text-petal-cream text-xs font-body"
                    data-testid="roleplay-modal-photo-count"
                  >
                    {modalPhotoIndex + 1} / {lightboxPhotos.length}
                  </span>
                </>
              )}
              <button
                onClick={(e) => { e.stopPropagation(); closeModal(); }}
                data-testid="roleplay-modal-close-button"
                aria-label={tr("關閉", 'Close')}
                className="absolute top-3 left-3 w-9 h-9 inline-flex items-center justify-center rounded-full bg-white/85 backdrop-blur-sm border border-petal-rule shadow-sm text-petal-ink hover:bg-white transition-colors"
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
              </button>
              <span
                className="absolute top-3 right-3"
                onClick={(e) => e.stopPropagation()}
              >
                <FavoriteButton
                  scriptId={selectedScript.id}
                  className="w-9 h-9 bg-white/85 backdrop-blur-sm border border-petal-rule shadow-sm hover:bg-white"
                />
              </span>
            </div>
            <div className="px-5 sm:px-8 pt-5 sm:pt-6 pb-4 sm:pb-5 border-b border-petal-rule">
              <div className="font-body text-xs sm:text-[11px] font-medium uppercase tracking-[0.08em] sm:tracking-[0.16em] text-petal-muted mb-2">
                — {selectedScript.isCustom ? tr('自訂劇本', 'Custom script') : tr('劇本', 'Script')}
              </div>
              <h3 className="font-display text-xl sm:text-2xl font-light tracking-tight text-petal-ink mb-1">
                {selectedScript.title}
              </h3>
              <p className="font-display italic font-light text-sm text-petal-muted">{selectedScript.scenario}</p>
              {selectedScript.location && (
                <p className="font-body text-xs text-petal-muted mt-1" data-testid="script-modal-location">
                  📍 {selectedScript.location}
                </p>
              )}
              <ScriptVideoRef
                productCode={selectedScript.productCode}
                trailerUrl={selectedScript.trailerUrl}
                className="mt-2"
              />
            </div>

            <div className="px-5 sm:px-8 py-5 sm:py-6">
              <div className="bg-petal-cream-2/40 p-4 sm:p-6 rounded-md border border-petal-rule-soft">
                <h4 className="font-body text-xs sm:text-[11px] font-medium uppercase tracking-[0.08em] sm:tracking-[0.14em] text-petal-muted mb-4 flex items-center">
                  <Play className="w-3.5 h-3.5 mr-1.5 text-petal-rose-deep" strokeWidth={1.5} />
                  {tr('劇本對話', 'Script dialogue')}
                </h4>
                <div className="whitespace-pre-line font-body text-petal-ink leading-relaxed text-base">
                  {selectedScript.script || tr('劇本內容載入中…', 'Loading script…')}
                </div>
              </div>

              {scriptHasUnresolvedGenderTokens(selectedScript.script || '') && (
                <div
                  data-testid="script-gender-hint"
                  className="mt-4 p-3 bg-petal-cream-2/60 border border-petal-rule rounded-md"
                >
                  <p className="font-body text-sm text-petal-ink-soft">
                    {tr('此劇本包含男女角色（[男]／[女]）。請你和另一半先到「設定」選擇性別，劇本就會自動帶入你們的暱稱。', 'This script has male and female roles ([男] / [女]). Have you and your partner choose your genders in Settings first, and the script will fill in your nicknames automatically.')}
                  </p>
                </div>
              )}

              {hasBegun && (
                <div className="mt-5 p-4 bg-petal-sage/10 border border-petal-sage/40 rounded-md">
                  <p className="font-body text-sm text-petal-sage-deep flex items-center">
                    <Heart className="w-3.5 h-3.5 mr-2" strokeWidth={1.5} />
                    {tr('已記錄一次親密時光到你們的愛情日曆中。', 'Recorded an intimate moment in your love calendar.')}
                  </p>
                </div>
              )}
            </div>

            <div className="sticky bottom-0 z-10 px-5 sm:px-8 py-4 border-t border-petal-rule bg-petal-cream/95 backdrop-blur-sm flex flex-col sm:flex-row justify-end gap-2 safe-pb">
              {selectedScript.isCustom && onEditScript && !hasBegun && (
                <button
                  onClick={() => {
                    // selectedScript.script holds the parsed display text —
                    // edit the stored original so placeholder tokens survive.
                    const original = customScripts.find((s) => s.id === selectedScript.id) ?? selectedScript;
                    onEditScript(original);
                    closeModal();
                  }}
                  data-testid="roleplay-modal-edit-button"
                  className="px-5 py-2 border border-petal-rule text-petal-ink-soft hover:border-petal-ink hover:text-petal-ink rounded-md font-body text-sm transition-colors"
                >
                  <Pencil className="w-3.5 h-3.5 inline mr-1.5" strokeWidth={1.5} />
                  {tr('編輯這份劇本', 'Edit this script')}
                </button>
              )}
              {!hasBegun ? (
                <button
                  onClick={handleBeginRoleplay}
                  data-testid="roleplay-modal-begin-button"
                  className="px-6 py-2 bg-petal-ink text-petal-cream rounded-md font-display italic text-base hover:bg-pink-700 transition-colors"
                >
                  <Play className="w-4 h-4 inline mr-1.5" strokeWidth={1.5} />
                  {tr('開始扮演 — 記入今晚', 'Start role play: add to tonight')}
                </button>
              ) : (
                <button
                  onClick={closeModal}
                  data-testid="roleplay-modal-finish-button"
                  className="px-6 py-2 bg-petal-ink text-petal-cream rounded-md font-display italic text-base hover:bg-pink-700 transition-colors"
                >
                  {tr('完成 →', 'Done →')}
                </button>
              )}
            </div>
          </div>
        </div>
        {lightboxOpen && lightboxPhotos.length > 0 && (
          <div
            data-testid="roleplay-modal-lightbox"
            className="fixed inset-0 z-[60] bg-black/85 flex items-center justify-center overflow-hidden overscroll-contain p-3 sm:p-8"
            onClick={() => setLightboxOpen(false)}
            onTouchStart={onPhotoTouchStart}
            onTouchEnd={(e) => onPhotoSwipeEnd(e, stepLightbox)}
            role="dialog"
            aria-modal="true"
            aria-label={tr("放大查看劇本照片", 'Enlarge script photo')}
          >
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setLightboxOpen(false); }}
              data-testid="roleplay-modal-lightbox-close"
              aria-label={tr("關閉放大檢視", 'Close enlarged view')}
              className="fixed top-4 right-4 w-10 h-10 inline-flex items-center justify-center rounded-full bg-white/90 text-petal-ink hover:bg-white shadow-sm z-10"
            >
              <X className="w-5 h-5" strokeWidth={1.5} />
            </button>

            {lightboxPhotos.length > 1 && (
              <>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); setLightboxIndex((i) => (i - 1 + lightboxPhotos.length) % lightboxPhotos.length); }}
                  data-testid="roleplay-modal-lightbox-prev"
                  aria-label={tr("上一張", 'Previous')}
                  className="fixed left-3 sm:left-6 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-full bg-white/90 text-petal-ink hover:bg-white shadow-sm z-10"
                >
                  <ChevronLeft className="w-6 h-6" strokeWidth={1.5} />
                </button>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); setLightboxIndex((i) => (i + 1) % lightboxPhotos.length); }}
                  data-testid="roleplay-modal-lightbox-next"
                  aria-label={tr("下一張", 'Next')}
                  className="fixed right-3 sm:right-6 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-full bg-white/90 text-petal-ink hover:bg-white shadow-sm z-10"
                >
                  <ChevronRight className="w-6 h-6" strokeWidth={1.5} />
                </button>
                <span
                  data-testid="roleplay-modal-lightbox-counter"
                  className="fixed bottom-5 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full bg-white/90 text-petal-ink text-sm font-body z-10"
                >
                  {lightboxIndex + 1} / {lightboxPhotos.length}
                </span>
              </>
            )}

            {isVideoUrl(lightboxPhotos[lightboxIndex]) ? (
              <video
                src={lightboxPhotos[lightboxIndex]}
                onClick={(e) => e.stopPropagation()}
                // Full-screen viewer gets full playback controls + sound, minus
                // the native download button (see hooks/useMediaProtection).
                controls
                controlsList="nodownload"
                disablePictureInPicture
                autoPlay
                playsInline
                className="block max-h-full max-w-full w-auto h-auto object-contain cursor-default"
                data-testid="roleplay-modal-lightbox-video"
              />
            ) : (
              <img
                src={lightboxPhotos[lightboxIndex]}
                alt={`${selectedScript.title} ${lightboxIndex + 1}`}
                onClick={(e) => e.stopPropagation()}
                // Fit the whole image within the viewport on any screen — never
                // crop or overflow. max-h/max-w + object-contain letterboxes it.
                className="block max-h-full max-w-full w-auto h-auto object-contain cursor-default"
                data-testid="roleplay-modal-lightbox-image"
              />
            )}
          </div>
        )}
        </>
      )}

      {/* Floating back-to-top — long script lists mean a lot of scrolling. */}
      {showBackToTop && (
        <button
          type="button"
          onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          data-testid="roleplay-back-to-top"
          aria-label={tr("回到最上面", 'Back to top')}
          className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] right-4 md:bottom-8 md:right-8 z-40 w-11 h-11 inline-flex items-center justify-center rounded-full bg-petal-ink text-petal-cream shadow-petal border border-petal-ink/10 hover:bg-pink-700 transition-colors"
        >
          <ArrowUp className="w-5 h-5" strokeWidth={1.5} />
        </button>
      )}
    </div>
  );
};

export default RoleplayView;
