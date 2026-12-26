import type { Anime } from '@/types/anime';
import { SITE_URL } from '@/lib/seo-config';

// The same public URLs feed the detail poster, social cards and JSON-LD.
export function publicArtwork(value?: string | null): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !/^(https?:\/\/|\/)/i.test(raw)) return null;
  try {
    const url = new URL(raw, /^\/system\//.test(raw)
      ? 'https://shikimori.one' : SITE_URL);
    if (url.protocol === 'http:' && /(^|\.)(shikimori\.(one|me|io)|anilist\.co|myanimelist\.net)$/.test(url.hostname)) url.protocol = 'https:';
    if (url.protocol !== 'https:' || url.username || url.password ||
        url.pathname.startsWith('/anime-placeholder')) return null;
    if (url.origin === SITE_URL && url.pathname.startsWith('/api/') &&
        !(url.pathname === '/api/image' && url.searchParams.has('url'))) return null;
    return url.href;
  } catch { return null; }
}

export function animePosterUrls(anime: Anime): string[] {
  const urls = [anime.coverImage, anime.image].flatMap(image => [
    image?.extraLarge, image?.large, image?.original,
    ...(image?.fallbackUrls ?? []).slice(0, 6), image?.medium, image?.preview,
  ]);
  return [...new Set(urls.map(publicArtwork).filter((url): url is string => Boolean(url)))];
}

export function seoImages(anime: Anime): string[] {
  const banner = publicArtwork(anime.bannerImage);
  return [...new Set([...(banner ? [banner] : []), ...animePosterUrls(anime)])].slice(0, 4);
}
