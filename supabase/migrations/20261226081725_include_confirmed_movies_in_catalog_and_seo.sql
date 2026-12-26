set local lock_timeout = '2s';
create or replace view public.anime_saved_playable_catalog with (security_invoker=true) as
select d.anime_id,d.slug,
  case when d.title ~ '[А-Яа-яЁё]' then d.title else coalesce(nullif(m.title_ru,''),d.title) end as title,
  d.aliases,coalesce(nullif(d.description,''),m.description) as description,
  case when cardinality(d.genres)>0 then d.genres else coalesce(m.genres,'{}') end as genres,
  d.tags,coalesce(nullif(btrim(d.poster_url),''),m.poster_url) as poster_url,
  d.search_text,d.embedding,d.updated_at,
  case when cardinality(d.studios)>0 then d.studios else coalesce(m.studios,'{}') end as studios,
  coalesce(d.format,m.format) as format,coalesce(d.start_year,m.start_year) as start_year,
  coalesce(nullif(d.total_episodes,0),m.episodes) as total_episodes,
  coalesce(d.finished,case when m.status='released' then true when m.status is not null then false end) as finished,
  d.catalog_metadata_version,d.catalog_updated_at,a.mal_id,a.last_success_at,
  m.status as provider_status,m.start_month,m.score as provider_score,m.episodes_aired,
  m.title_romaji as provider_romaji
from public.anime_search_documents d
join public.anime_availability a on a.anime_id=d.anime_id
left join public.anime_shikimori_metadata m on m.mal_id=a.mal_id
where a.availability_status='playable' and (a.max_episode>0 or coalesce(d.format,m.format) in ('MOVIE','Фильм'))
  and nullif(btrim(coalesce(nullif(btrim(d.poster_url),''),m.poster_url)),'') is not null;

-- Recover confirmed films even when the episodic catalogue has no row.
-- Only the signed background job calls this function. Never override a noindex decision.
create or replace function public.repair_playable_movie_seo()
returns table(inserted_slug text)
language sql security invoker set search_path = '' as $$
  with candidates as (
    select v.anime_id, case when v.slug like '%-' || v.anime_id::text then v.slug
           else v.slug || '-' || v.anime_id::text end as stable_slug,
           btrim(v.title) as title, v.poster_url, v.finished,
           (1 + (v.start_year is not null)::int + (coalesce(v.total_episodes,0)>0)::int
              + (coalesce(cardinality(v.genres),0)>0)::int) as score
    from public.anime_saved_playable_catalog v
    where v.format in ('MOVIE','Фильм') and v.anime_id > 0
      and v.last_success_at is not null
      and v.slug ~ '^[a-z0-9][a-z0-9-]{1,158}[a-z0-9]$'
      and char_length(btrim(v.title)) between 1 and 240
      and btrim(v.title) !~* '^(anime|аниме|без названия|unknown|untitled)( *[0-9]+)?$'
      and v.poster_url ~ '^https://[^/[:space:]]+/'
      and coalesce(array_to_string(v.genres,','),'') !~* 'hentai|хентай'
      and not exists (select 1 from public.seo_anime_index i where i.anime_id=v.anime_id)
    order by v.anime_id
    limit 100
  )
  insert into public.seo_anime_index
    (anime_id,slug,title,image_url,status,source_shard,sitemap_shard,quality_score,
     indexable,content_fingerprint,last_content_change_at,last_verified_at,updated_at)
  select anime_id,stable_slug,title,poster_url,case when finished then 'FINISHED' end,
         -1, anime_id % 70, score, true,
         encode(sha256(convert_to(concat_ws('|',anime_id,stable_slug,title,poster_url),'UTF8')),'hex'),
         now(),now(),now()
  from candidates
  on conflict (anime_id) do nothing
  returning slug::text
$$;
revoke all on function public.repair_playable_movie_seo() from public, anon, authenticated;
grant execute on function public.repair_playable_movie_seo() to service_role;
select count(*) from public.repair_playable_movie_seo();
