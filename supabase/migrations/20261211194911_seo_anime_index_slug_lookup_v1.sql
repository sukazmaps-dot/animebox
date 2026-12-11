-- Exact SEO index lookups are a high-frequency route resolution path.
-- This index is intentionally non-unique: no slug duplicates were found
-- during the production check, but this performance patch does not add a
-- uniqueness constraint to the SEO index.
create index if not exists seo_anime_index_slug_lookup_idx
  on public.seo_anime_index using btree (slug) include (anime_id);
