import { NextRequest, NextResponse } from 'next/server';
import { createBoundedWork } from '@/lib/bounded-work';
import { createPublicResultCache } from '@/lib/public-result-cache';
import { privateNoStoreHeaders, publicApiCacheHeaders } from '@/lib/edge-cache-policy';

const JIKAN_API = 'https://api.jikan.moe/v4/anime';
const FETCH_TIMEOUT_MS = 4_000;
const cacheHeaders = publicApiCacheHeaders({
  browserSeconds: 86_400,
  edgeSeconds: 86_400,
  staleWhileRevalidateSeconds: 604_800,
});

// A failed AniList CDN is recovered from MAL only when a visible poster needs it.
// Cache metadata by MAL ID and keep upstream concurrency below Jikan's public limit.
const posterLookup = createPublicResultCache<string>({
  ttlMs: 86_400_000,
  maxEntries: 256,
  maxBytes: 64 * 1024,
  cacheWhen: value => value.length > 0,
});
const lookupWork = createBoundedWork(2, 8);

function validMalPoster(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      (url.hostname !== 'cdn.myanimelist.net' && !url.hostname.endsWith('.myanimelist.net'))
    ) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ malId: string }> },
) {
  const { malId: rawId } = await params;
  if (!/^\d{1,10}$/.test(rawId) || Number(rawId) <= 0) {
    return NextResponse.json(
      { error: 'Некорректный MAL ID' },
      { status: 400, headers: privateNoStoreHeaders() },
    );
  }

  const malId = String(Number(rawId));
  try {
    const imageUrl = await posterLookup(malId, signal => lookupWork.run(
      signal,
      async () => {
        const response = await fetch(`${JIKAN_API}/${malId}`, {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'AnimeBox/1.0 (+https://youranimebox.com)',
          },
          next: { revalidate: 86_400 },
          signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`jikan-poster-http-${response.status}`);
        }

        const payload = await response.json() as {
          data?: {
            images?: {
              webp?: { large_image_url?: string; image_url?: string };
              jpg?: { large_image_url?: string; image_url?: string };
            };
          };
        };
        const images = payload.data?.images;
        return validMalPoster(
          images?.webp?.large_image_url ||
          images?.jpg?.large_image_url ||
          images?.webp?.image_url ||
          images?.jpg?.image_url,
        ) ?? '';
      },
    ), request.signal);

    if (!imageUrl) {
      return NextResponse.json(
        { error: 'Постер отсутствует в Jikan' },
        { status: 404, headers: privateNoStoreHeaders() },
      );
    }

    // Keep the actual image delivery inside AnimeBox's SSRF-safe, bounded proxy.
    const imageProxy = new URL('/api/image', request.url);
    imageProxy.searchParams.set('url', imageUrl);
    imageProxy.searchParams.set('fallback', 'error');

    return NextResponse.redirect(imageProxy, {
      status: 307,
      headers: {
        ...cacheHeaders,
        'X-AnimeBox-Image-Fallback': 'jikan',
      },
    });
  } catch (error) {
    if (request.signal?.aborted) {
      return new NextResponse(null, { status: 499, headers: privateNoStoreHeaders() });
    }
    const busy = error instanceof Error && error.message === 'origin-busy';
    const status = busy ? 503 : 502;
    return NextResponse.json(
      { error: 'Резервный источник изображений временно недоступен' },
      {
        status,
        headers: {
          ...privateNoStoreHeaders(),
          ...(busy ? { 'Retry-After': '1' } : {}),
        },
      },
    );
  }
}
