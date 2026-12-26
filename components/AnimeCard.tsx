import AnimeCardContent from '@/components/AnimeCardContent';
import { animeHref } from '@/lib/anime-url';
import AnimeIntentLink from '@/components/AnimeIntentLink';
import type { Anime } from '@/types/anime';

import AnimeImage from '@/components/AnimeImage';
import { getAnimeTitle, isAnimeOngoing } from '@/lib/anime-display';
import { formatAnimeScore } from '@/lib/anime-score';
import { mergeAnimeImageSources } from '@/lib/anime-metadata-merge';

function formatLabel(
  format: string | null | undefined,
): string {
  if (!format) return 'Аниме';

  const labels: Record<string, string> = {
    TV: 'ТВ',
    'ТВ': 'ТВ',
    TV_SHORT: 'Короткометражный сериал',
    'ТВ (Короткое)': 'Короткометражный сериал',
    MOVIE: 'Фильм',
    'Фильм': 'Фильм',
    OVA: 'OVA',
    ONA: 'ONA',
    SPECIAL: 'Спецвыпуск',
    'Спешл': 'Спецвыпуск',
    MUSIC: 'Музыка',
    'Клип': 'Музыка',
  };

  return labels[format] ?? format;
}


function yearLabel(anime: Anime): string | null {
  const year = Number(anime.startDate?.year ?? 0);
  return Number.isInteger(year) && year > 1900 ? String(year) : null;
}

export default function AnimeCard({
  anime,
  compact = false,
  watchedEpisode = null,
  discoveryMatch = null,
  imageLoading = 'near',
  imageFetchPriority = 'auto',
  displayTitle,
}: {
  anime: Anime;
  compact?: boolean;
  watchedEpisode?: number | null;
  discoveryMatch?: { percent: number; reasons?: string[] } | null;
  imageLoading?: 'lazy' | 'eager' | 'near';
  imageFetchPriority?: 'high' | 'low' | 'auto';
  displayTitle?: string;
}) {
  const title = getAnimeTitle(anime);
  const year = yearLabel(anime);
  const scoreLabel = formatAnimeScore(anime);
  const metaLabel = [year, formatLabel(anime.format), scoreLabel ? `★ ${scoreLabel}` : null].filter(Boolean).join(' · ');
  const episode =
    typeof watchedEpisode === 'number' &&
    Number.isInteger(watchedEpisode) &&
    watchedEpisode > 0
      ? watchedEpisode
      : null;
  const totalEpisodes =
    typeof anime.episodes === 'number' &&
    Number.isInteger(anime.episodes) &&
    anime.episodes > 0
      ? anime.episodes
      : null;
  const progressPercent =
    episode && totalEpisodes
      ? Math.min(100, Math.max(2, (episode / totalEpisodes) * 100))
      : null;
  const ongoing = isAnimeOngoing(anime);

  return (
    <AnimeIntentLink
      href={animeHref(anime)}
      aria-label={title}
      className={`anime-card anime-card--signature flex h-full min-w-0 flex-col ${
        compact ? 'anime-card--compact' : ''
      }`}
    >
      <AnimeCardContent media={
        <div
        className="anime-card__image-wrap aspect-[2/3] shrink-0"
        style={{ aspectRatio: '2 / 3' }}
      >
        <div className="anime-card__image-fill">
          <AnimeImage
            image={mergeAnimeImageSources(anime.coverImage, anime.image)}
            malId={anime.idMal ?? anime.mal_id}
            alt={title}
            englishName={anime.title?.english || anime.title?.romaji}
            className="anime-card__image"
            loading={imageLoading}
            fetchPriority={imageFetchPriority}
            sizes="(min-width: 3400px) 250px, (min-width: 3000px) 235px, (min-width: 2400px) 225px, (min-width: 1920px) 215px, (orientation: landscape) and (max-height: 600px) 18vw, (max-width: 480px) 42vw, (max-width: 760px) 31vw, (max-width: 1024px) 22vw, (max-width: 1280px) 17vw, 205px"
            quality={70}
            sourcePreference="compact"
            preset="card"
            format="auto"
          />
        </div>

        <span className="anime-card__rating">
          <span aria-hidden="true">★</span>
          {formatAnimeScore(anime) ?? '—'}
        </span>

        <span className="anime-card__state">
          {formatLabel(anime.format) === 'Фильм' ? 'Фильм' : episode ? `эп. ${episode}` : ongoing ? 'онгоинг' : year || formatLabel(anime.format)}
        </span>

        <span className="anime-card__shine" aria-hidden="true" />

        {progressPercent != null && (
          <span className="anime-card__watch-progress" aria-hidden="true">
            <i style={{ width: `${progressPercent}%` }} />
          </span>
        )}
      </div>
      }>
      <div className="anime-card__body flex min-w-0 flex-1 flex-col">
        <h3 className="line-clamp-2">
          {displayTitle || title}
        </h3>

        {discoveryMatch && (
          <div className="anime-card__match" title={discoveryMatch.reasons?.join(' · ')}>
            <strong>{discoveryMatch.percent}%</strong>
            <span>{discoveryMatch.reasons?.[0] || 'совпадение'}</span>
          </div>
        )}

        {episode ? (
          <div className="anime-card__personal">
            <span aria-hidden="true" />
            <strong>Продолжить</strong>
            <small>эпизод {episode}</small>
          </div>
        ) : (
          <div className="anime-card__meta" title={metaLabel}>{metaLabel}          </div>
        )}
      </div>
      </AnimeCardContent>
    </AnimeIntentLink>
  );
}
