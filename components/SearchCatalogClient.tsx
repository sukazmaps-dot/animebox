'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AnimeCard from '@/components/AnimeCard';
import AnimeImage from '@/components/AnimeImage';
import AnimeBoxLoader from '@/components/ui/AnimeBoxLoader';
import PlaceholderIcon from '@/components/ui/PlaceholderIcon';
import Icon from '@/components/Icon';
import MoodFilter from '@/components/catalog/MoodFilter';
import CatalogFilterPanel from '@/components/catalog/CatalogFilterPanel';
import CatalogMobileFilters from '@/components/catalog/CatalogMobileFilters';
import ActiveCatalogFilters, { catalogActiveFilterLabels } from '@/components/catalog/ActiveCatalogFilters';
import {
  getAnimesWithMeta,
  isAbortError,
  type AnimeSearchMeta,
} from '@/lib/anime-client';
import type { CatalogMood } from '@/lib/catalog-moods';
import type { Anime } from '@/types/anime';
import AdSlot from '@/components/monetization/AdSlot';
import { parseAnimeSearchIntent } from '@/lib/search-intent';
import {
  describeSmartDiscoveryIntent,
  discoveryConstraintChips,
  parseSmartDiscoveryQuery,
  rankSmartDiscoveryCandidates,
  removeDiscoveryConstraint,
  smartDiscoveryMatch,
} from '@/lib/smart-discovery';
import { getSmartDiscovery, type SmartDiscoveryResponse } from '@/lib/discovery-client';
import { fetchTasteGraph, readCachedTasteGraph, type TasteGraph } from '@/lib/taste-graph';
import { trackProductClientEvent } from '@/lib/product-events-client';
import { CATALOG_AD_BREAK_INDEX, CATALOG_PAGE_SIZE } from '@/lib/catalog-pagination';
import { ANIME_FAVORITES_STORAGE_KEY, readAnimeFavorites } from '@/lib/anime-storage';
import { getAnimeTitle, isAnimeOngoing } from '@/lib/anime-display';
import {
  animeTaxonomyValueMatches,
  findAnimeGenre,
  findAnimeTag,
} from '@/lib/anime-taxonomy';
import {
  CATALOG_DEMOGRAPHICS,
  CATALOG_DISCOVERY_FILTERS,
  CATALOG_STUDIOS,
  DEFAULT_CATALOG_FILTERS,
  catalogFilterCount,
  catalogFiltersAreDefault,
  catalogFiltersEqual,
  catalogFiltersToProviderOptions,
  parseCatalogFiltersFromSearchParams,
  writeCatalogFiltersToUrl,
  type CatalogFiltersState,
} from '@/lib/catalog-filter-state';
import { formatCatalogSeason, monthToCatalogSeason } from '@/lib/catalog-season';
import { classifySearchQuery } from '@/lib/search-query';
import {
  getInstantAnimeSearch,
  type InstantSearchPayload,
} from '@/lib/instant-search-client';
import { createCatalogPageGate, waitForCurrentPreview } from '@/lib/catalog-request-state';
import { reconcileCatalogFirstPage, mergeAnimePages } from '@/lib/anime-metadata-merge';
import styles from './SearchCatalogClient.module.css';

const SEARCH_DEBOUNCE_MS = 90;

type DiscoveryMeta = Pick<SmartDiscoveryResponse, 'seed' | 'meta'>;
type CatalogView = 'catalog' | 'saved';

type SearchTimingState = {
  query: string;
  startedAt: number;
  firstResultAt: number | null;
  firstResultSource: 'instant' | 'authoritative' | 'discovery' | null;
  enrichmentSent: boolean;
};

type SearchTimingRef = {
  current: SearchTimingState | null;
};

function searchNow() {
  return typeof performance !== 'undefined'
    ? performance.now()
    : Date.now();
}

function timingQuery(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

function startSearchTiming(
  ref: SearchTimingRef,
  value: string,
) {
  const query = timingQuery(value);

  if (query.length < 2) {
    ref.current = null;
    return;
  }

  if (ref.current?.query === query) return;

  ref.current = {
    query,
    startedAt: searchNow(),
    firstResultAt: null,
    firstResultSource: null,
    enrichmentSent: false,
  };
}

function trackSearchFirstResult(
  ref: SearchTimingRef,
  value: string,
  input: {
    source: 'instant' | 'authoritative' | 'discovery';
    resultCount: number;
    mode: string;
    serverMs?: number | null;
    deliveryMs?: number | null;
    cacheStatus?: string | null;
  },
) {
  const query = timingQuery(value);
  if (query.length < 2 || input.resultCount <= 0) return;

  if (ref.current?.query !== query) {
    startSearchTiming(ref, query);
  }

  const timing = ref.current;
  if (!timing || timing.firstResultAt !== null) return;

  const now = searchNow();
  timing.firstResultAt = now;
  timing.firstResultSource = input.source;

  trackProductClientEvent('search_first_result', {
    source: 'catalog_search',
    path: '/search',
    entityType: 'search_performance',
    entityId: 'search:first-result',
    metadata: {
      latency_ms: Math.max(0, Math.round(now - timing.startedAt)),
      result_source: input.source,
      result_count: input.resultCount,
      query_length: query.length,
      search_mode: input.mode,
      server_ms: input.serverMs ?? null,
      delivery_ms: input.deliveryMs ?? null,
      cache_status: input.cacheStatus ?? null,
    },
  });
}

function trackSearchEnrichment(
  ref: SearchTimingRef,
  value: string,
  input: {
    resultCount: number;
    localIndexUsed?: boolean | null;
    fallbackUsed?: string | null;
  },
) {
  const query = timingQuery(value);
  const timing = ref.current;

  if (
    query.length < 2 ||
    !timing ||
    timing.query !== query ||
    timing.enrichmentSent
  ) {
    return;
  }

  if (timing.firstResultAt === null && input.resultCount > 0) {
    trackSearchFirstResult(ref, query, {
      source: 'authoritative',
      resultCount: input.resultCount,
      mode: 'title',
    });
  }

  const current = ref.current;
  if (!current || current.enrichmentSent) return;

  const now = searchNow();
  current.enrichmentSent = true;

  trackProductClientEvent('search_enrichment_ready', {
    source: 'catalog_search',
    path: '/search',
    entityType: 'search_performance',
    entityId: 'search:enrichment-ready',
    metadata: {
      latency_ms: Math.max(0, Math.round(now - current.startedAt)),
      delta_from_first_ms:
        current.firstResultAt === null
          ? null
          : Math.max(0, Math.round(now - current.firstResultAt)),
      first_result_source: current.firstResultSource,
      result_count: input.resultCount,
      query_length: query.length,
      local_index_used: input.localIndexUsed ?? null,
      provider_fallback_used: Boolean(input.fallbackUsed),
    },
  });
}

function seedTitle(seed: SmartDiscoveryResponse['seed']) {
  if (!seed) return '';
  return seed.russian || seed.title?.russian || seed.title?.english || seed.title?.romaji || 'Аниме';
}
function normalizedText(value: string) {
  return value.toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').trim();
}
function favoriteMatchesGenre(anime: Anime, genreValue: string) {
  const genre = findAnimeGenre(genreValue);
  return genre ? animeTaxonomyValueMatches(anime.genres, genre) : true;
}
function favoriteMatchesTag(anime: Anime, tagValue: string) {
  const tag = findAnimeTag(tagValue);
  return tag ? animeTaxonomyValueMatches(anime.tags, tag) : true;
}
function favoriteMatchesStudio(anime: Anime, studioName: string) {
  const expected = normalizedText(studioName);
  const studios = Array.isArray(anime.studios) ? anime.studios : [];
  return studios.some((studio: { name?: unknown }) =>
    typeof studio?.name === 'string' && normalizedText(studio.name) === expected,
  );
}

export default function SearchCatalogClient({
  initialResults,
  initialQuery = '',
  initialView = 'catalog',
  initialFilters = DEFAULT_CATALOG_FILTERS,
  initialSource = 'provider',
  initialHasNextPage,
  initialSnapshotComplete = false,
}: {
  initialResults: Anime[];
  initialQuery?: string;
  initialView?: CatalogView;
  initialFilters?: CatalogFiltersState;
  initialSource?: 'provider' | 'saved';
  initialHasNextPage?: boolean;
  initialSnapshotComplete?: boolean;
}) {
  const normalizedInitialQuery = initialQuery.trim();
  const [view, setView] = useState<CatalogView>(initialView);
  const [liveQuery, setLiveQuery] = useState(normalizedInitialQuery);
  const [query, setQuery] = useState(normalizedInitialQuery);
  const liveQueryRef = useRef(liveQuery);
  const requestSequenceRef = useRef(0);
  const activeCatalogControllerRef =
    useRef<AbortController | null>(null);
  const filterHistoryModeRef = useRef<'replace' | 'push' | 'restore' | 'none'>('replace');
  const emptyResultSignatureRef = useRef('');
  const searchAnalyticsSignatureRef = useRef('');
  const searchTimingRef = useRef<SearchTimingState | null>(null);
  const searchClassification = useMemo(
    () => (query ? classifySearchQuery(query) : null),
    [query],
  );
  const searchIntent = useMemo(
    () => searchClassification?.titleIntent ?? (
      query ? parseAnimeSearchIntent(query) : null
    ),
    [query, searchClassification],
  );
  const discoveryIntent = useMemo(
    () => searchClassification?.discoveryIntent ?? (
      query ? parseSmartDiscoveryQuery(query) : null
    ),
    [query, searchClassification],
  );
  const discoveryDescription = useMemo(() => (discoveryIntent?.isDiscovery ? describeSmartDiscoveryIntent(discoveryIntent) : []), [discoveryIntent]);
  const discoveryChips = useMemo(() => (discoveryIntent?.isDiscovery ? discoveryConstraintChips(discoveryIntent) : []), [discoveryIntent]);

  const [filters, setFilters] = useState<CatalogFiltersState>(initialFilters);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selectedMood, setSelectedMood] = useState<CatalogMood>('any');
  const [favorites, setFavorites] = useState<Anime[]>([]);
  const [tasteGraph, setTasteGraph] = useState<TasteGraph | null>(null);
  const [results, setResults] = useState<Anime[]>(initialResults);
  const [loading, setLoading] = useState(initialView === 'catalog' && (Boolean(normalizedInitialQuery) || initialResults.length === 0));
  const [error, setError] = useState('');
  const [catalogNotice, setCatalogNotice] = useState('');
  const [retryNonce, setRetryNonce] = useState(0);
  const resultScopeRef = useRef<string | null>(initialResults.length
    ? JSON.stringify([query, filters, selectedMood]) : null);
  const paginationSourceRef = useRef<string | null>(initialResults.length ? initialSource : null);
  const retryPageRef = useRef<number | null>(null);
  const consumedRetryRef = useRef(0);
  const [discoveryMeta, setDiscoveryMeta] = useState<DiscoveryMeta | null>(null);
  const [searchMeta, setSearchMeta] = useState<AnimeSearchMeta | null>(null);
  const [instantPreviewQuery, setInstantPreviewQuery] =
    useState<string | null>(null);
  const [pageState, setPageState] = useState({ query, page: 1 });
  const page = pageState.query === query ? pageState.page : 1;
  const [pageGate] = useState(createCatalogPageGate);
  const initialRenderRef = useRef(true);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const [hasNextPage, setHasNextPage] = useState(initialHasNextPage ?? initialResults.length >= CATALOG_PAGE_SIZE);

  useEffect(() => { liveQueryRef.current = liveQuery; }, [liveQuery]);


  useEffect(() => {
    const syncFavorites = () => setFavorites(readAnimeFavorites());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === ANIME_FAVORITES_STORAGE_KEY) syncFavorites();
    };
    syncFavorites();
    window.addEventListener('storage', onStorage);
    window.addEventListener('anime-favorites-changed', syncFavorites);
    window.addEventListener('pageshow', syncFavorites);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('anime-favorites-changed', syncFavorites);
      window.removeEventListener('pageshow', syncFavorites);
    };
  }, []);

  useEffect(() => {
    const onLiveSearch = (event: Event) => {
      const detail = (event as CustomEvent<{ query?: unknown }>).detail;
      const next = typeof detail?.query === 'string' ? detail.query : '';

      if (next.trim() !== liveQueryRef.current.trim()) {
        // Make the previous authoritative request stale immediately instead
        // of waiting for the 90 ms debounced query state to catch up.
        requestSequenceRef.current += 1;
        pageGate.block();
        activeCatalogControllerRef.current?.abort();
      }

      startSearchTiming(searchTimingRef, next);
      liveQueryRef.current = next;
      setLiveQuery(next);
    };
    window.addEventListener('animebox-search-input', onLiveSearch);
    return () => window.removeEventListener('animebox-search-input', onLiveSearch);
  }, [pageGate]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = liveQuery.trim();
      // Typing and undoing within one debounce window cancelled the
      // request, but setting the same query won't restart the effect.
      if (next === query && activeCatalogControllerRef.current?.signal.aborted) {
        setRetryNonce(current => current + 1);
      }
      setQuery((current) => current === next ? current : next);
      setPageState(current => current.query === next ? current : { query: next, page: 1 });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [liveQuery, query]);

  useEffect(() => {
    const controller = new AbortController();
    const frame = window.requestAnimationFrame(() => {
      const cachedGraph = readCachedTasteGraph();
      if (cachedGraph) setTasteGraph((current) => current ?? cachedGraph);
    });
    void fetchTasteGraph(controller.signal).then((graph) => { if (graph) setTasteGraph(graph); }).catch((tasteError) => {
      if (tasteError instanceof Error && tasteError.name === 'AbortError') return;
    });
    const onTasteGraph = (event: Event) => {
      const graph = (event as CustomEvent<TasteGraph>).detail ?? readCachedTasteGraph();
      if (graph) setTasteGraph(graph);
    };
    window.addEventListener('animebox-taste-graph-updated', onTasteGraph);
    return () => {
      window.cancelAnimationFrame(frame);
      controller.abort();
      window.removeEventListener('animebox-taste-graph-updated', onTasteGraph);
    };
  }, []);

  useEffect(() => {
    if (view === 'saved') {
      queueMicrotask(() => { setLoading(false); setError(''); });
      return;
    }
    if (initialRenderRef.current) {
      initialRenderRef.current = false;
      if (!query && (catalogFiltersAreDefault(filters) ||
          (initialSnapshotComplete && initialSource === 'saved' && catalogFiltersEqual(filters, initialFilters))) && selectedMood === 'any' && page === 1 && initialResults.length > 0) {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setLoading(false);
        return;
      }
    }

    if (query.length >= 2) {
      startSearchTiming(searchTimingRef, query);
    }

    pageGate.block();
    const controller = new AbortController();
    activeCatalogControllerRef.current?.abort();
    activeCatalogControllerRef.current = controller;

    const requestId = ++requestSequenceRef.current;
    const requestQuery = query;
    const requestScope = JSON.stringify([query, filters, selectedMood]);
    const refresh = consumedRetryRef.current !== retryNonce;
    consumedRetryRef.current = retryNonce;
    retryPageRef.current = null;
    const requestIsCurrent = () => {
      if (
        controller.signal.aborted ||
        requestId !== requestSequenceRef.current
      ) {
        return false;
      }

      return requestQuery === liveQueryRef.current.trim();
    };

    async function load() {
      let authoritativeSettled = false;
      let acceptLatePreview = false;
      let excludedPreviewIds: number[] = [];
      let errorOccurred = false;
      let instantShown = false;
      let instantPromise: Promise<InstantSearchPayload> | null = null;

      setLoading(true);
      setError('');
      setCatalogNotice('');

      try {
        if (
          query &&
          searchClassification?.mode === 'context' &&
          discoveryIntent?.isDiscovery &&
          page === 1 &&
          catalogFiltersAreDefault(filters)
        ) {
          setInstantPreviewQuery(null);
          const payload = await getSmartDiscovery(query, Math.max(CATALOG_PAGE_SIZE, 30), controller.signal);
          const personalized = rankSmartDiscoveryCandidates(payload.items, discoveryIntent, { tasteGraph, strict: false });
          authoritativeSettled = true;
          if (!requestIsCurrent()) return;
          setCatalogNotice('');
          const discoveryResults = personalized.slice(
            0,
            Math.max(CATALOG_PAGE_SIZE, 30),
          );
          trackSearchFirstResult(searchTimingRef, query, {
            source: 'discovery',
            resultCount: discoveryResults.length,
            mode: 'context',
          });
          setResults(discoveryResults);
          resultScopeRef.current = requestScope;
          setDiscoveryMeta({ seed: payload.seed, meta: payload.meta });
          setSearchMeta(null);
          setHasNextPage(false);
          trackProductClientEvent('smart_discovery_search', {
            source: 'search', path: '/search', entityType: 'search_query', entityId: query.slice(0, 255),
            metadata: {
              similar_to: discoveryIntent.similarTo, include_genres: discoveryIntent.includeGenres,
              exclude_terms: discoveryIntent.excludeTerms, max_episodes: discoveryIntent.maxEpisodes,
              min_episodes: discoveryIntent.minEpisodes, min_year: discoveryIntent.minYear,
              relaxed: Boolean(payload.meta?.relaxed),
              seed_resolved: Boolean(payload.meta?.seedResolved),
              seed_match_kind: payload.meta?.seedMatchKind ?? null,
              query_mode: payload.meta?.queryMode ?? 'context',
              context_tags: payload.meta?.contextTags ?? [],
              candidate_count: payload.meta?.candidateCount ?? null,
              results: personalized.length,
            },
          });
        } else {
          const canUseInstantPreview =
            query.length >= 2 &&
            page === 1 &&
            searchClassification?.mode !== 'context' &&
            catalogFiltersAreDefault(filters) &&
            selectedMood === 'any';

          if (canUseInstantPreview) {
            instantPromise = getInstantAnimeSearch(
              query,
              Math.max(CATALOG_PAGE_SIZE, 18),
              controller.signal,
            );

            void instantPromise
              .then((payload) => {
                if (
                  (authoritativeSettled && !acceptLatePreview) ||
                  !requestIsCurrent() ||
                  payload.items.length === 0
                ) {
                  return;
                }

                instantShown = true;
                trackSearchFirstResult(searchTimingRef, query, {
                  source: 'instant',
                  resultCount: payload.items.length,
                  mode: 'title',
                  serverMs: payload.tookMs ?? null,
                  deliveryMs: payload.clientElapsedMs ?? null,
                  cacheStatus: payload.clientCacheStatus ?? null,
                });
                const sameScope = resultScopeRef.current === requestScope;
                resultScopeRef.current = requestScope;
                setResults(current => reconcileCatalogFirstPage(payload.items, current, {
                  sameScope, partial: true, registryDegraded: false,
                  excludedIds: excludedPreviewIds,
                  preview: true,
                }));
                if (authoritativeSettled) return;
                setInstantPreviewQuery(query);
                setDiscoveryMeta(null);
                setSearchMeta(null);
                // The authoritative provider request is already in flight and
                // owns the final pagination state. Keep the first local page
                // interactive instead of blanking the grid behind a loader.
                setHasNextPage(false);
              })
              .catch((instantError) => {
                if (
                  !(instantError instanceof Error) ||
                  instantError.name !== 'AbortError'
                ) {
                  console.debug(
                    '[Search] instant local lane unavailable',
                    instantError,
                  );
                }
              });
          } else {
            setInstantPreviewQuery(null);
          }

          const providerFilters = catalogFiltersToProviderOptions(filters);
          const requestOptions = {
            search: query || undefined,
            page,
            limit: CATALOG_PAGE_SIZE,
            order: providerFilters.order,
            genres: providerFilters.genres.length > 0 ? providerFilters.genres : undefined,
            tags: providerFilters.tags.length > 0 ? providerFilters.tags : undefined,
            year: providerFilters.year,
            status: providerFilters.status,
            format: providerFilters.format,
            season: providerFilters.season,
            studioNames: providerFilters.studioNames.length > 0 ? providerFilters.studioNames : undefined,
            mood: selectedMood,
            // Use the same playable snapshot across all catalog pages.
            catalogSource: filters.status === 'upcoming' ? undefined : ('saved' as const),
          };

          let payload = await getAnimesWithMeta(
            requestOptions,
            { signal: controller.signal, refresh },
          );

          // A saved substring miss isn't a definitive title miss. Reuse
          // the availability-checked instant request, in either arrival order.
          if (instantPromise && payload.catalogMeta?.source === 'saved' &&
              !payload.anime.length && payload.pagination?.hasNextPage === false) {
            const fallback = await waitForCurrentPreview(instantPromise, requestIsCurrent);
            if (!fallback.current) return;
            const excluded = new Set(payload.availabilityExcludedIds ?? []);
            const items = fallback.preview?.items.filter(item => !excluded.has(item.id));
            if (items?.length) {
              payload = { ...payload, anime: items };
            }
          }

          // Partial saved responses do not cancel a slower verified preview.
          // Keep the saved page interactive without waiting for the instant lane.
          acceptLatePreview = page === 1 && payload.catalogMeta?.source === 'saved' && payload.catalogMeta?.completeness !== 'full';
          excludedPreviewIds = payload.availabilityExcludedIds ?? [];
          authoritativeSettled = true;
          if (!requestIsCurrent()) return;
          const source = payload.catalogMeta?.source ?? 'provider';
          if (page > 1 && paginationSourceRef.current !== source) {
            // SSR and API offsets differ; restart cleanly, never mix pages.
            paginationSourceRef.current = source;
            setPageState({ query, page: 1 });
            return;
          }
          setInstantPreviewQuery(null);
          setCatalogNotice(payload.catalogMeta?.message ?? '');
          if (page === 1 && query.length >= 2) {
            trackSearchFirstResult(searchTimingRef, query, {
              source: 'authoritative',
              resultCount: payload.anime.length,
              mode: searchClassification?.mode ?? 'title',
            });
            trackSearchEnrichment(searchTimingRef, query, {
              resultCount: payload.anime.length,
              localIndexUsed: payload.searchMeta?.localIndexUsed ?? null,
              fallbackUsed: payload.searchMeta?.fallbackUsed ?? null,
            });
          }
          const sameScope = resultScopeRef.current === requestScope;
          resultScopeRef.current = requestScope;
          paginationSourceRef.current = source;
          setResults((current) =>
            page === 1
              ? reconcileCatalogFirstPage(payload.anime, current, {
                  sameScope,
                  partial: Boolean(payload.catalogMeta) && payload.catalogMeta?.completeness !== 'full',
                  registryDegraded: source === 'degraded',
                  excludedIds: payload.availabilityExcludedIds,
                })
              : mergeAnimePages(current, payload.anime).filter(
                  anime => !payload.availabilityExcludedIds?.includes(anime.id),
                ),
          );
          if (page === 1) {
            setSearchMeta(payload.searchMeta ?? null);
          }
          setDiscoveryMeta(null);
          setHasNextPage(
            payload.pagination?.hasNextPage ??
            payload.anime.length === CATALOG_PAGE_SIZE,
          );
        }
      } catch (loadError: unknown) {
        if (
          isAbortError(loadError) ||
          !requestIsCurrent()
        ) {
          return;
        }

        authoritativeSettled = true;

        if (!instantShown && instantPromise) {
          const fallback = await waitForCurrentPreview(instantPromise, requestIsCurrent);
          if (!fallback.current) return;
          const fallbackPreview = fallback.preview;

          if (
            fallbackPreview?.items.length &&
            requestIsCurrent()
          ) {
            instantShown = true;
            trackSearchFirstResult(searchTimingRef, query, {
              source: 'instant',
              resultCount: fallbackPreview.items.length,
              mode: 'title',
              serverMs: fallbackPreview.tookMs ?? null,
              deliveryMs: fallbackPreview.clientElapsedMs ?? null,
              cacheStatus: fallbackPreview.clientCacheStatus ?? null,
            });
            const sameScope = resultScopeRef.current === requestScope;
            resultScopeRef.current = requestScope;
            setResults(current => reconcileCatalogFirstPage(fallbackPreview.items, current, {
              sameScope, partial: true, registryDegraded: false,
              preview: true,
            }));
            setInstantPreviewQuery(query);
            setHasNextPage(false);
          }
        }

        errorOccurred = true;
        // A newer query may have started while the fallback lane was awaited.
        if (!requestIsCurrent()) return;
        pageGate.block();
        setHasNextPage(false);
        if (page === 1) {
          setDiscoveryMeta(null);
          setSearchMeta(null);
        }
        setError(
          retryPageRef.current === 1
            ? 'Источник каталога изменился. Обнови результаты, чтобы продолжить. Загруженные карточки сохранены.'
            : instantShown
            ? 'Полный поиск временно недоступен. Показываем быстрые локальные результаты.'
            : page > 1
              ? 'Не удалось загрузить следующую страницу. Уже загруженные карточки сохранены. Нажмите «Повторить».'
              : 'Не удалось обновить каталог. Показываем последние доступные результаты.',
        );
      } finally {
        authoritativeSettled = true;
        if (
          requestIsCurrent()
        ) {
          if (!errorOccurred) pageGate.release();
          setLoading(false);
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      if (activeCatalogControllerRef.current === controller) {
        activeCatalogControllerRef.current = null;
      }
    };
  }, [discoveryIntent, filters, initialResults, initialFilters, initialSnapshotComplete, initialSource, page, query, retryNonce, selectedMood, tasteGraph, view, pageGate, searchClassification?.mode]);

  function retryCatalog() {
    pageGate.block();
    requestSequenceRef.current += 1;
    activeCatalogControllerRef.current?.abort();
    if (retryPageRef.current === 1) setPageState({ query, page: 1 });
    setRetryNonce(current => current + 1);
  }

  const requestNextPage = useCallback(() => {
    if (!pageGate.claim({
      loading,
      hasNextPage,
      failed: Boolean(error),
      query,
      liveQuery: liveQueryRef.current.trim(),
    })) return;

    // Lock synchronously before React commits loading or the next page.
    setPageState((current) => ({
      query,
      page: (current.query === query ? current.page : 1) + 1,
    }));
  }, [error, hasNextPage, loading, query, pageGate]);

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || view !== 'catalog' || loading || error || !hasNextPage ||
        discoveryIntent?.isDiscovery || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) requestNextPage();
    }, { rootMargin: '900px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [discoveryIntent?.isDiscovery, error, hasNextPage, loading, requestNextPage, view]);

  useEffect(() => {
    const mode = filterHistoryModeRef.current;

    if (mode === 'restore') {
      filterHistoryModeRef.current = 'none';
      return;
    }

    const url = writeCatalogFiltersToUrl(new URL(window.location.href), filters);
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;

    if (nextUrl !== currentUrl) {
      if (mode === 'push') {
        window.history.pushState(window.history.state, '', nextUrl);
      } else {
        window.history.replaceState(window.history.state, '', nextUrl);
      }
    }

    filterHistoryModeRef.current = 'none';
  }, [filters]);

  useEffect(() => {
    const onPopState = () => {
      pageGate.block();
      requestSequenceRef.current += 1;
      activeCatalogControllerRef.current?.abort();
      activeCatalogControllerRef.current = null;
      filterHistoryModeRef.current = 'restore';
      setFilters(parseCatalogFiltersFromSearchParams(new URL(window.location.href).searchParams));
      setPageState({ query: liveQueryRef.current.trim(), page: 1 });
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [pageGate]);

  function applySearchQuery(nextValue: string) {
    const next = nextValue.replace(/\s+/g, ' ').trim();

    if (next !== liveQueryRef.current.trim()) {
      pageGate.block();
      requestSequenceRef.current += 1;
      activeCatalogControllerRef.current?.abort();
    }

    startSearchTiming(searchTimingRef, next);
    liveQueryRef.current = next;
    setLiveQuery(next);
    window.dispatchEvent(new CustomEvent('animebox-search-input', { detail: { query: next } }));
    const url = new URL(window.location.href);
    if (next) url.searchParams.set('search', next); else url.searchParams.delete('search');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }
  function applyView(nextView: CatalogView) {
    if (nextView === view) return;

    pageGate.block();
    requestSequenceRef.current += 1;
    activeCatalogControllerRef.current?.abort();
    activeCatalogControllerRef.current = null;
    setView(nextView);
    const url = new URL(window.location.href);
    if (nextView === 'saved') url.searchParams.set('view', 'saved'); else url.searchParams.delete('view');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }
  function commitFilters(next: CatalogFiltersState) {
    if (catalogFiltersEqual(filters, next)) return;

    pageGate.block();
    requestSequenceRef.current += 1;
    activeCatalogControllerRef.current?.abort();
    activeCatalogControllerRef.current = null;
    filterHistoryModeRef.current = 'push';
    setFilters(next);
    setPageState({ query, page: 1 });
  }

  function commitMood(nextMood: CatalogMood) {
    if (nextMood === selectedMood) return;

    pageGate.block();
    requestSequenceRef.current += 1;
    activeCatalogControllerRef.current?.abort();
    activeCatalogControllerRef.current = null;
    setSelectedMood(nextMood);
    setPageState({ query, page: 1 });
  }

  function clearStructuredFilters() {
    if (catalogFiltersAreDefault(filters)) return;
    trackProductClientEvent('catalog_filters_cleared', {
      source: 'catalog',
      path: '/search',
      entityType: 'catalog_filters',
      entityId: 'all',
      metadata: { active_filter_count: catalogFilterCount(filters) },
    });
    commitFilters(DEFAULT_CATALOG_FILTERS);
  }

  function trackCatalogFilterChange(filter: string, value: string) {
    trackProductClientEvent(
      filter === 'sort' ? 'catalog_sort_changed' : 'catalog_filter_changed',
      {
        source: 'catalog',
        path: '/search',
        entityType: 'catalog_filter',
        entityId: filter,
        metadata: {
          filter,
          value,
          active_filter_count: catalogFilterCount(filters),
        },
      },
    );
  }

  function toggleFiltersPanel() {
    const next = !filtersOpen;
    setFiltersOpen(next);
    if (next) {
      trackProductClientEvent('catalog_filter_panel_opened', {
        source: 'catalog',
        path: '/search',
        entityType: 'surface',
        entityId: 'catalog_filters',
        metadata: { active_filter_count: catalogFilterCount(filters) },
      });
    }
  }

  const savedResults = useMemo(() => {
    const normalizedQuery = normalizedText(query);
    return favorites.filter((anime) => {
      if (normalizedQuery) {
        const title = normalizedText([getAnimeTitle(anime), anime.title?.romaji, anime.title?.english, anime.title?.native].filter(Boolean).join(' '));
        if (!title.includes(normalizedQuery)) return false;
      }
      const demographicTags = filters.demographics.flatMap<string>((id) => {
        const option = CATALOG_DEMOGRAPHICS.find((item) => item.id === id);
        return option ? [option.providerTag] : [];
      });
      if (demographicTags.length > 0 && !demographicTags.some((tag) => favoriteMatchesTag(anime, tag))) return false;

      for (const id of filters.discovery) {
        const option = CATALOG_DISCOVERY_FILTERS.find((item) => item.id === id);
        if (!option) continue;
        if (option.provider === 'genre' && !favoriteMatchesGenre(anime, option.value)) return false;
        if (option.provider === 'tag' && !favoriteMatchesTag(anime, option.value)) return false;
      }

      const studioNames = filters.studios.flatMap<string>((id) => {
        const studio = CATALOG_STUDIOS.find((item) => item.id === id);
        return studio ? [studio.providerName] : [];
      });
      if (studioNames.length > 0 && !studioNames.every((studio) => favoriteMatchesStudio(anime, studio))) return false;

      if (filters.season && Number(anime.startDate?.year ?? 0) !== filters.season.year) return false;
      if (filters.status === 'ongoing' && !isAnimeOngoing(anime)) return false;
      if (filters.status === 'finished' && isAnimeOngoing(anime)) return false;
      if (filters.status === 'upcoming' && normalizedText(String(anime.status ?? '')) !== 'анонс') return false;

      if (filters.format) {
        const expectedFormat = ({
          TV: ['тв', 'tv'],
          MOVIE: ['фильм', 'movie'],
          OVA: ['ova'],
          ONA: ['ona'],
          SPECIAL: ['спешл', 'special'],
        } as const)[filters.format];
        const actualFormat = normalizedText(String(anime.format ?? ''));
        if (!expectedFormat.some((value) => actualFormat === value)) return false;
      }

      if (filters.season) {
        const actualSeason = monthToCatalogSeason(Number(anime.startDate?.month ?? 0));
        if (actualSeason !== filters.season.season) return false;
      }

      return true;
    });
  }, [favorites, filters, query]);

  const hasStructuredFilters = !catalogFiltersAreDefault(filters);
  const hasFilters = hasStructuredFilters || (view === 'catalog' && selectedMood !== 'any');
  const filterCount = catalogFilterCount(filters);
  const displayResults = view === 'saved' ? savedResults : results;
  const displayLoading = view === 'catalog' && loading;
  const showCatalogAd = view === 'catalog' && !loading && results.length >= 8;
  const catalogAdBreakIndex = results.length > CATALOG_AD_BREAK_INDEX ? CATALOG_AD_BREAK_INDEX : results.length;
  const catalogLead = showCatalogAd ? results.slice(0, catalogAdBreakIndex) : results;
  const catalogTail = showCatalogAd ? results.slice(catalogAdBreakIndex) : [];
  const instantPreviewActive =
    view === 'catalog' &&
    loading &&
    results.length > 0 &&
    instantPreviewQuery === query;
  const refreshing =
    view === 'catalog' &&
    loading &&
    results.length > 0 &&
    !instantPreviewActive;
  const enrichingSearch = instantPreviewActive;
  const recognizedSeed = view === 'catalog' ? discoveryMeta?.seed ?? null : null;
  const discoverySeedForMatch = recognizedSeed ? { genres: recognizedSeed.genres ?? [], episodes: recognizedSeed.episodes ?? null } : null;
  const closestQuery = discoveryIntent?.similarTo ? `похожее на ${discoveryIntent.similarTo}` : discoveryIntent?.includeGenres[0] ?? '';
  const searchCorrection =
    searchMeta?.correction &&
    normalizedText(searchMeta.correction) !== normalizedText(query)
      ? searchMeta.correction
      : null;
  const activeFilterLabels = useMemo(() => catalogActiveFilterLabels(filters), [filters]);
  const relaxationActions = useMemo(() => {
    const actions: Array<{ label: string; next: CatalogFiltersState }> = [];

    const lastStudio = filters.studios.at(-1);
    if (lastStudio) {
      const studio = CATALOG_STUDIOS.find((item) => item.id === lastStudio);
      actions.push({
        label: `Убрать ${studio?.label ?? 'студию'}`,
        next: { ...filters, studios: filters.studios.filter((id) => id !== lastStudio) },
      });
    }

    if (filters.season) {
      actions.push({
        label: `Убрать ${formatCatalogSeason(filters.season)}`,
        next: { ...filters, season: null },
      });
    }

    const lastDiscovery = filters.discovery.at(-1);
    if (lastDiscovery) {
      const option = CATALOG_DISCOVERY_FILTERS.find((item) => item.id === lastDiscovery);
      actions.push({
        label: `Убрать ${option?.label ?? 'тему'}`,
        next: { ...filters, discovery: filters.discovery.filter((id) => id !== lastDiscovery) },
      });
    }

    const lastDemographic = filters.demographics.at(-1);
    if (lastDemographic) {
      const option = CATALOG_DEMOGRAPHICS.find((item) => item.id === lastDemographic);
      actions.push({
        label: `Убрать ${option?.label ?? 'демографию'}`,
        next: { ...filters, demographics: filters.demographics.filter((id) => id !== lastDemographic) },
      });
    }

    if (filters.format) actions.push({ label: 'Убрать формат', next: { ...filters, format: null } });
    if (filters.status) actions.push({ label: 'Убрать статус', next: { ...filters, status: null } });

    return actions.slice(0, 2);
  }, [filters]);

  useEffect(() => {
    if (
      view !== 'catalog' ||
      loading ||
      error ||
      results.length > 0 ||
      (!query && !hasFilters)
    ) {
      if (results.length > 0) emptyResultSignatureRef.current = '';
      return;
    }

    const signature = JSON.stringify({
      query,
      filters,
      mood: selectedMood,
    });
    if (emptyResultSignatureRef.current === signature) return;
    emptyResultSignatureRef.current = signature;

    trackProductClientEvent('catalog_empty_result', {
      source: 'catalog',
      path: '/search',
      entityType: 'catalog_filters',
      entityId: query || 'filters',
      metadata: {
        query: query || null,
        active_filters: activeFilterLabels,
        mood: selectedMood,
      },
    });
  }, [activeFilterLabels, error, filters, hasFilters, loading, query, results.length, selectedMood, view]);

  useEffect(() => {
    if (view !== 'catalog' || loading || error) return;

    const settled = query.trim();
    if (settled.length < 2) return;

    const signature = [
      settled,
      searchClassification?.mode ?? 'title',
      results.map((anime) => anime.id).join(','),
      catalogFilterCount(filters),
    ].join('|');

    if (searchAnalyticsSignatureRef.current === signature) return;
    searchAnalyticsSignatureRef.current = signature;

    trackProductClientEvent(
      searchClassification?.mode === 'context'
        ? 'search_context_query'
        : 'search_query',
      {
        source: 'catalog_search',
        path: '/search',
        entityType: 'search_query',
        entityId: settled.slice(0, 255),
        metadata: {
          results: results.length,
          discovery: searchClassification?.mode === 'context',
          search_mode: searchMeta?.mode ?? searchClassification?.mode ?? 'title',
          correction: searchMeta?.correction ?? null,
          active_filter_count: catalogFilterCount(filters),
        },
      },
    );

    if (results.length === 0) {
      trackProductClientEvent('search_zero_result', {
        source: 'catalog_search',
        path: '/search',
        entityType: 'search_query',
        entityId: settled.slice(0, 255),
        metadata: {
          discovery: searchClassification?.mode === 'context',
          search_mode: searchClassification?.mode ?? 'title',
          active_filter_count: catalogFilterCount(filters),
        },
      });
    }
  }, [
    error,
    filters,
    loading,
    query,
    results,
    searchClassification?.mode,
    searchMeta,
    view,
  ]);

  return (
    <div className="search-page" data-ab-layout="catalog">
      <div className="page-heading">
        <h1 className="ab-page-title">Каталог</h1>
        <p>Найди историю под своё настроение.</p>


        {view === 'catalog' && searchClassification?.mode === 'context' && discoveryDescription.length > 0 && (
          <div className={styles.smartDiscoveryHint}><span className={styles.smartDiscoveryBadge}>Smart Search</span><span>{discoveryDescription.join(' · ')}</span></div>
        )}
        {view === 'catalog' && searchClassification?.mode === 'context' && discoveryChips.length > 0 && (
          <div className={styles.discoveryChips} aria-label="Понятые условия поиска">
            {discoveryChips.map((chip) => {
              const removable = chip.id !== 'similar';
              return (
                <button key={chip.id} type="button" className={styles.discoveryChip} disabled={!removable} title={removable ? 'Убрать это условие' : 'Распознанный референс'} onClick={() => { if (removable) applySearchQuery(removeDiscoveryConstraint(query, chip.id)); }}>
                  {chip.label}{removable ? <span aria-hidden="true">×</span> : null}
                </button>
              );
            })}
          </div>
        )}
        {recognizedSeed && (
          <div className={styles.seedCard}>
            <div className={styles.seedPoster}><AnimeImage image={recognizedSeed.coverImage} alt={seedTitle(recognizedSeed)} englishName={recognizedSeed.title?.english || recognizedSeed.title?.romaji} sizes="48px" quality={60} /></div>
            <div><span>Ищем похожее на</span><strong>{seedTitle(recognizedSeed)}</strong><small>{recognizedSeed.startDate?.year ? `${recognizedSeed.startDate.year} · ` : ''}{recognizedSeed.episodes ? `${recognizedSeed.episodes} серий` : 'длительность уточняется'}</small></div>
          </div>
        )}
        {view === 'catalog' && discoveryMeta?.meta?.relaxed && <p className={styles.relaxedHint}>Точных совпадений по всем условиям мало — показываем ближайшие варианты.</p>}
        {view === 'catalog' && searchClassification?.mode !== 'context' && searchIntent && searchIntent.titleQuery !== searchIntent.normalized && (
          <p className="mt-2 text-xs text-[color-mix(in_srgb,var(--ab-ui-accent)_70%,transparent)]">Понял запрос: <strong className="text-[var(--ab-ui-accent)]">{searchIntent.titleQuery}</strong>{searchIntent.seasonNumber ? ` · сезон ${searchIntent.seasonNumber}` : ''}{searchIntent.partNumber ? ` · часть ${searchIntent.partNumber}` : ''}{searchIntent.episodeNumber ? ` · серия ${searchIntent.episodeNumber}` : ''}</p>
        )}
        {view === 'catalog' && searchCorrection && (
          <div className={styles.searchCorrection} role="status">
            <span>Возможно, ты искал</span>
            <button
              type="button"
              onClick={() => {
                trackProductClientEvent('search_correction_click', {
                  source: 'catalog_search',
                  path: '/search',
                  entityType: 'search_query',
                  entityId: searchCorrection.slice(0, 255),
                  metadata: { query, correction: searchCorrection },
                });
                applySearchQuery(searchCorrection);
              }}
            >
              {searchCorrection}
            </button>
          </div>
        )}
      </div>

      <div className={styles.filterBar}>
        <div className={styles.catalogTabs} aria-label="Раздел каталога">
          <button type="button" className={view === 'catalog' ? styles.catalogTabActive : styles.catalogTab} onClick={() => applyView('catalog')}>Каталог</button>
          <button type="button" className={view === 'saved' ? styles.catalogTabActive : styles.catalogTab} onClick={() => applyView('saved')}>
            Сохранённые{favorites.length > 0 ? <span>{favorites.length}</span> : null}
          </button>
        </div>
        {view === 'catalog' && <MoodFilter value={selectedMood} onChange={commitMood} />}
        <button type="button" className={`${styles.filterToggle} ${filtersOpen || filterCount > 0 ? styles.filterToggleActive : ''}`} aria-expanded={filtersOpen} onClick={toggleFiltersPanel}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="currentColor" stroke="none"/><circle cx="16" cy="17" r="2" fill="currentColor" stroke="none"/></svg>Фильтры{filterCount > 0 ? <b>{filterCount}</b> : null}
        </button>
      </div>

      {filtersOpen && (
        <>
          <CatalogFilterPanel
            filters={filters}
            onChange={commitFilters}
            onClear={clearStructuredFilters}
            onFilterChange={trackCatalogFilterChange}
          />
          <CatalogMobileFilters
            filters={filters}
            onChange={commitFilters}
            onClear={clearStructuredFilters}
            onDone={() => setFiltersOpen(false)}
            onFilterChange={trackCatalogFilterChange}
          />
        </>
      )}

      <ActiveCatalogFilters
        filters={filters}
        onChange={commitFilters}
        onClear={clearStructuredFilters}
        onRemoved={(filter, value) => {
          trackProductClientEvent('catalog_filter_removed', {
            source: 'catalog',
            path: '/search',
            entityType: 'catalog_filter',
            entityId: filter,
            metadata: { filter, value, active_filter_count: filterCount },
          });
        }}
      />

      <section className={`section ${styles.catalogResults}`} aria-busy={displayLoading}>
        <div className="section-head">
          <h2 className="section-title">{view === 'saved' ? 'Сохранённые' : liveQuery.trim() || hasFilters ? 'Результаты' : 'Популярное'}</h2>
          <span className="section-link">
            {view === 'saved'
              ? `${displayResults.length} сохранено`
              : enrichingSearch
                ? `${displayResults.length} найдено · уточняем…`
                : refreshing
                  ? 'Ищем…'
                  : `Тайтлов: ${displayResults.length}`}
          </span>
        </div>

        {view === 'catalog' && catalogNotice && (
          <div className={styles.staleNotice} role="status">
            <span>{catalogNotice}</span>
            <button type="button" onClick={retryCatalog} disabled={loading}>Повторить</button>
          </div>
        )}
        {view === 'catalog' && error && results.length > 0 && (
          <div className={styles.staleNotice} role="status">
            <span>{error}</span>
            <button type="button" onClick={retryCatalog}>Повторить</button>
          </div>
        )}

        {displayLoading && results.length === 0 ? (
          <div><AnimeBoxLoader label="Подбираем аниме…" size={46} /><div className="loading-grid" aria-hidden="true">{Array.from({ length: 10 }).map((_, index) => <div key={index} className="skeleton skeleton--card" />)}</div></div>
        ) : view === 'catalog' && error && results.length === 0 ? (
          <div className={`empty-state ${styles.assetEmpty}`}>
            <span className={styles.emptyMascot} aria-hidden="true"><Icon name="search" size={42} /></span>
            <strong>Не удалось загрузить результаты</strong>
            <span>{error}</span>
            <div className={styles.emptyActions}>
              <button type="button" onClick={retryCatalog}>Повторить</button>
            </div>
          </div>
        ) : displayResults.length ? (
          <div className={refreshing ? styles.resultsRefreshing : styles.resultsStable}>
            {view === 'saved' ? (
              <div className="anime-grid">
                {savedResults.map((anime, index) => (
                  <AnimeCard
                    key={anime.id}
                    anime={anime}
                    imageLoading={index < 2 ? 'eager' : 'near'}
                    imageFetchPriority={index < 2 ? 'high' : 'low'}
                  />
                ))}
              </div>
            ) : (
              <>
                {(refreshing || enrichingSearch) && (
                  <div className={styles.refreshLine} aria-hidden="true" />
                )}
                <div className="anime-grid">
                  {catalogLead.map((anime, index) => (
                    <AnimeCard
                      key={anime.id}
                      anime={anime}
                      imageLoading={index < 2 ? 'eager' : 'near'}
                      imageFetchPriority={index < 2 ? 'high' : 'low'}
                      discoveryMatch={
                        searchClassification?.mode === 'context' && discoveryIntent
                          ? smartDiscoveryMatch(anime, discoveryIntent, {
                              seed: discoverySeedForMatch,
                              tasteGraph,
                            })
                          : null
                      }
                    />
                  ))}
                </div>
                {showCatalogAd && <div className="catalog-ad-break" aria-label="Рекламная пауза"><AdSlot placement="catalog-after-results" format="horizontal" className="monetization-ad--catalog" /></div>}
                {catalogTail.length > 0 && (
                  <div className="anime-grid anime-grid--after-ad">
                    {catalogTail.map((anime) => (
                      <AnimeCard
                        key={anime.id}
                        anime={anime}
                        imageLoading="near"
                        imageFetchPriority="low"
                        discoveryMatch={
                          discoveryIntent?.isDiscovery
                            ? smartDiscoveryMatch(anime, discoveryIntent, {
                                seed: discoverySeedForMatch,
                                tasteGraph,
                              })
                            : null
                        }
                      />
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          <div className={`empty-state ${styles.assetEmpty}`}>
            <PlaceholderIcon className={styles.emptyMascot} variant={view === 'saved' ? 'saved' : 'search'} />
            <strong>{view === 'saved' ? favorites.length === 0 ? 'Сохранённых пока нет' : 'Ничего не подходит под фильтры' : searchClassification?.mode === 'context' ? 'Точных совпадений не нашли' : hasStructuredFilters ? 'Под такую подборку ничего не нашли' : 'Ничего не найдено'}</strong>
            <span>
              {view === 'saved'
                ? favorites.length === 0
                  ? 'Добавляй тайтлы в избранное — они появятся здесь.'
                  : 'Попробуй убрать часть тегов, студию, сезон или статус.'
                : discoveryIntent?.similarTo && discoveryMeta?.meta?.seedResolved === false
                  ? `Не удалось уверенно распознать «${discoveryIntent.similarTo}». Попробуй другое написание.`
                  : activeFilterLabels.length > 0
                    ? `${activeFilterLabels.join(' · ')}. Попробуй немного расширить условия.`
                    : 'Попробуй изменить запрос, фильтры или настроение.'}
            </span>
            <div className={styles.emptyActions}>
              {view === 'catalog' && relaxationActions.map((action) => (
                <button
                  key={action.label}
                  type="button"
                  onClick={() => {
                    trackProductClientEvent('catalog_filter_removed', {
                      source: 'catalog',
                      path: '/search',
                      entityType: 'catalog_filter',
                      entityId: 'empty_state_relax',
                      metadata: { label: action.label },
                    });
                    // This runs only in onClick; action.next is filter state, not a ref.
                    // eslint-disable-next-line react-hooks/refs
                    commitFilters(action.next);
                  }}
                >
                  {action.label}
                </button>
              ))}
              {view === 'catalog' && searchCorrection && (
                <button type="button" onClick={() => applySearchQuery(searchCorrection)}>
                  Искать «{searchCorrection}»
                </button>
              )}
              {view === 'catalog' && discoveryIntent?.isDiscovery && closestQuery && closestQuery !== query && <button type="button" onClick={() => applySearchQuery(closestQuery)}>Показать ближайшие</button>}
              {(query || hasFilters) && <button type="button" className={styles.secondaryAction} onClick={() => { clearStructuredFilters(); commitMood('any'); applySearchQuery(''); }}>Сбросить всё</button>}
            </div>
          </div>
        )}

        {view === 'catalog' && results.length > 0 && !discoveryIntent?.isDiscovery && hasNextPage && (
          <div ref={loadMoreRef} className="pagination" aria-live="polite">
            <button
              type="button"
              disabled={loading}
              onClick={requestNextPage}
            >
              {loading ? 'Загружаем…' : 'Показать ещё'}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
