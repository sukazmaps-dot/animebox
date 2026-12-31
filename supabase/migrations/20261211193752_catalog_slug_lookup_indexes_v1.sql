-- Exact slug lookups are high-frequency route/catalog hot paths.
-- Both tables contain duplicate slugs, so these indexes are intentionally
-- non-unique. INCLUDE columns allow the common id/slug lookup to be index-only.
create index if not exists anime_search_documents_slug_lookup_idx
  on public.anime_search_documents using btree (slug) include (anime_id);

create index if not exists anime_catalog_slug_lookup_idx
  on public.anime_catalog using btree (slug) include (id);
