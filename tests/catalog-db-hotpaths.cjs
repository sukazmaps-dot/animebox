const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const migration = read('supabase/migrations/20261211193136_search_v4_indexed_candidates_v1.sql');
const slugMigration = read('supabase/migrations/20261211193752_catalog_slug_lookup_indexes_v1.sql');
const seoSlugMigration = read('supabase/migrations/20261211194911_seo_anime_index_slug_lookup_v1.sql');
const searchIndex = read('lib/search-index-server.ts');
const savedCatalog = read('lib/saved-catalog-server.ts');
const instantRoute = read('app/api/search/instant/route.ts');
const suggestionsRoute = read('app/api/search/suggestions/route.ts');
const suggestionsUi = read('components/SearchSuggestions.tsx');

const candidateStart = migration.indexOf('candidate_ids as materialized');
const candidatesEnd = migration.indexOf('candidates as materialized', candidateStart);
assert(candidateStart >= 0 && candidatesEnd > candidateStart, 'indexed candidate CTE must exist');
const candidateSql = migration.slice(candidateStart, candidatesEnd);

assert(candidateSql.includes("char_length(n.q) = 3"), 'three-character search keeps indexed contains lookup');
assert(candidateSql.includes("n.q <% d.search_text"), '4+ character lookup uses trigram word-similarity operator');
assert(candidateSql.includes('union all'), 'mutually exclusive candidate branches must not be combined with OR');
assert(!/\bor\b/i.test(candidateSql), 'candidate retrieval must not regress to OR/full-table plan');
assert(!candidateSql.includes('d.search_text % n.q'), 'whole-document similarity branch must stay removed');
assert(migration.includes('join candidate_ids ids using (anime_id)'), 'candidate IDs must hydrate through the primary key');
assert(migration.includes('security invoker'), 'RPC must keep SECURITY INVOKER');
assert(migration.includes('grant execute on function public.search_anime_hybrid_lexical_v4(text, integer)\n  to service_role'), 'RPC remains service-role only');
assert(migration.includes('revoke all on function public.search_anime_hybrid_lexical_v4(text, integer)'), 'public execute remains revoked');

assert((searchIndex.match(/normalized\.length < 3/g) || []).length >= 2, 'both local search lanes must stop before querying for 2-character terms');
assert(savedCatalog.includes('staleIfErrorMs: 90_000'), 'saved public catalog must have bounded stale-if-error');
assert(savedCatalog.includes('ttlMs: 20_000'), 'saved public catalog cache TTL must stay short');
assert(savedCatalog.includes('maxEntries: 64'), 'saved public catalog cache must have a finite entry count');
assert(savedCatalog.includes('maxBytes: 6 * 1024 * 1024'), 'saved public catalog cache must have a memory ceiling');
assert(savedCatalog.includes('cacheWhen: page => page.anime.length > 0'), 'empty saved-catalog responses must not be cached');
assert(savedCatalog.includes('savedCatalogPageCache(cacheKey'), 'saved catalog loader must use the bounded public cache');
assert(savedCatalog.includes('filter(value => value.length >= 3)'), 'saved fallback must not query two-character tokens');

assert(instantRoute.includes('query.length < 3'), 'instant API must short-circuit two-character requests');
assert(suggestionsRoute.includes('query.length < 3'), 'suggestions API must short-circuit two-character requests');
assert(suggestionsUi.includes('trimmedQuery.length < 3'), 'suggestions UI must not issue a two-character request');


assert(slugMigration.includes('anime_search_documents_slug_lookup_idx'), 'search documents must have an exact slug index');
assert(slugMigration.includes('anime_catalog_slug_lookup_idx'), 'catalog must have an exact slug index');
assert(slugMigration.includes('include (anime_id)'), 'search document slug lookup should cover anime_id');
assert(slugMigration.includes('include (id)'), 'catalog slug lookup should cover id');
assert(!/create unique index/i.test(slugMigration), 'duplicate slugs must remain supported by non-unique indexes');
assert(seoSlugMigration.includes('seo_anime_index_slug_lookup_idx'), 'SEO slug lookup must have a B-tree index');
assert(seoSlugMigration.includes('include (anime_id)'), 'SEO slug lookup should cover anime_id');
assert(!/create unique index/i.test(seoSlugMigration), 'SEO slug lookup remains non-unique');

console.log('PASS: indexed v4 candidate contract, exact slug indexes, short-query DB guard and bounded stale public catalog cache');
