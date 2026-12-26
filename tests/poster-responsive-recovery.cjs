/* Behavioural coverage: real image candidates, responsive endpoints, mounted
 * components and the shared warmup observer. No outbound image requests. */
process.env.NODE_ENV = 'test';
process.env.NEXT_PUBLIC_MEDIA_ORIGIN = 'https://media.youranimebox.com';
process.env.NEXT_PUBLIC_MEDIA_RU_ORIGIN = 'https://ru-media.test';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { create, act } = require('react-test-renderer');
global.IS_REACT_ACT_ENVIRONMENT = true;
const modules = new Map();
function load(file, mocks = {}) {
  if (modules.has(file) && !Object.keys(mocks).length) return modules.get(file);
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  new Function('require', 'module', 'exports', code)(name => {
    if (name in mocks) return mocks[name];
    if (name.startsWith('@/')) return load(name.slice(2) + '.ts');
    return require(name);
  }, mod, mod.exports);
  if (!Object.keys(mocks).length) modules.set(file, mod.exports);
  return mod.exports;
}
const delivery = load('lib/media-delivery.ts');
const service = load('lib/image-service.ts');
const poster = { extraLarge: 'https://s4.anilist.co/extra-large.jpg',
  large: 'https://s4.anilist.co/large.jpg', medium: 'https://s4.anilist.co/medium.jpg',
  fallbackUrls: ['https://shikimori.io/system/animes/original/20.jpg'] };
const parseSet = value => value.split(', ').map(entry => {
  const [raw, width] = entry.split(' ');
  return { url: new URL(raw), width };
});
const candidates = service.getImageCandidates(poster, 'compact', { preset: 'card', quality: 70 });
const candidateSourceHost = candidate => {
  const url = new URL(candidate, 'https://youranimebox.com');
  const source = url.searchParams.get('url');
  return source ? new URL(source).hostname : url.hostname;
};
const jikan = '/api/jikan/anime?malId=20&format=image';
const art = load('lib/anime-artwork.ts');
const sample = { coverImage: { medium: '//s4.anilist.co/m.jpg', large: '/anime-placeholder.svg' },
  image: { original: '/system/animes/original/1.jpg', preview: 'https://cdn.myanimelist.net/p.jpg' } };
assert.deepEqual(art.animePosterUrls(sample), ['https://s4.anilist.co/m.jpg','https://shikimori.one/system/animes/original/1.jpg','https://cdn.myanimelist.net/p.jpg']);
assert.equal(art.seoImages({...sample, bannerImage:'https://s4.anilist.co/banner.jpg'})[0], 'https://s4.anilist.co/banner.jpg');
assert.equal(art.publicArtwork('/api/private'),null);
assert.equal(art.publicArtwork('javascript:alert(1)'),null);
assert.equal(art.publicArtwork('https://user@host.test/a.jpg'),null);
assert.equal(art.publicArtwork('http://shikimori.one/1.jpg'),'https://shikimori.one/1.jpg');
assert.deepEqual(art.seoImages({coverImage:{large:'/anime-placeholder.svg'}}),[]);
assert.deepEqual(art.animePosterUrls({coverImage:{extraLarge:'/a.jpg',fallbackUrls:['/a.jpg','/b.jpg']}}),['https://youranimebox.com/a.jpg','https://youranimebox.com/b.jpg']);
assert.equal(service.normalizeImageUrl('//bad host/a'),null);
assert.deepEqual(service.buildImageRecoveryChain(['/anime-placeholder.svg','/cover.jpg'],[jikan]),['/cover.jpg',jikan]);
assert.deepEqual(service.buildImageRecoveryChain([],[jikan]),[jikan]);
const recovery = service.buildImageRecoveryChain(candidates, [jikan]);
const shikimoriIndex = recovery.findIndex(candidate => candidateSourceHost(candidate).endsWith('shikimori.io'));
const jikanIndex = recovery.indexOf(jikan);
const sameAniListProxyIndex = recovery.findIndex(candidate =>
  candidate.startsWith('/api/image?') && candidateSourceHost(candidate).endsWith('anilist.co'));
assert.ok(shikimoriIndex >= 0 && shikimoriIndex < jikanIndex);
assert.ok(jikanIndex >= 0 && jikanIndex < sameAniListProxyIndex);
const anilistOnly = service.buildImageRecoveryChain(
  service.getImageCandidates({ extraLarge: 'https://s4.anilist.co/only.jpg' }, 'compact', { preset: 'card' }),
  [jikan],
);
assert.ok(anilistOnly.indexOf(jikan) < anilistOnly.findIndex(candidate =>
  candidate.startsWith('/api/image?') && candidateSourceHost(candidate).endsWith('anilist.co')));
assert.equal(service.buildImageRecoveryChain(candidates).includes(jikan), false);
const shikimoriBackup = '/api/image?' + new URLSearchParams({url:'https://shikimori.io/one.jpg',fallback:'error'});
const malBackup = '/api/image?' + new URLSearchParams({url:'https://cdn.myanimelist.net/two.jpg',fallback:'error'});
const boundedRecovery = service.buildImageRecoveryChain([
  `https://media.youranimebox.com/image?${new URLSearchParams({url:'https://s4.anilist.co/one.jpg'})}`,
  `https://ru-media.test/image?${new URLSearchParams({url:'https://s4.anilist.co/one.jpg'})}`,
  shikimoriBackup,
  malBackup,
  '/api/image?' + new URLSearchParams({url:'https://s4.anilist.co/one.jpg',fallback:'error'}),
], [jikan]);
assert.equal(boundedRecovery.indexOf(jikan), 3,
  'one independent image source gets a chance, then Jikan is guaranteed before further provider retries');
assert.ok(boundedRecovery.indexOf(malBackup) > boundedRecovery.indexOf(jikan));


assert.equal(new URL(candidates[0]).searchParams.get('url'), poster.extraLarge);
assert.equal(new URL(candidates[1]).origin, 'https://ru-media.test');
const cardSet = parseSet(service.getImageMediaSrcSet(poster, 'compact', 'card', 70));
assert.deepEqual(cardSet.map(x => x.width), ['240w', '360w', '540w', '720w']);
assert.ok(cardSet.every(x => x.url.searchParams.get('url') === poster.extraLarge && x.url.searchParams.get('q') === '70'));
const tiny = service.getImageCandidates(poster, 'compact', { preset: 'tiny' });
assert.equal(new URL(tiny[0]).searchParams.get('url'), poster.large, 'tiny origins retain their budget');
assert.equal(new URL(tiny[0]).searchParams.get('w'), '144');
for (const format of ['webp', 'avif', 'auto']) {
  const set = parseSet(service.getImageCandidateMediaSrcSet(candidates[1], 'card', 70, format));
  assert.ok(set.every(x => x.url.origin === 'https://ru-media.test' &&
    x.url.searchParams.get('url') === poster.extraLarge && x.url.searchParams.get('f') === format));
}
for (const invalid of [poster.extraLarge, '/api/image?url=x', '/anime-placeholder.svg',
  'https://unrelated.test/image?url=' + encodeURIComponent(poster.extraLarge),
  'https://media.youranimebox.com/not-image?url=' + encodeURIComponent(poster.extraLarge),
  'https://media.youranimebox.com/image?url=javascript:alert(1)',
  'https://media.youranimebox.com/image?url=' + encodeURIComponent(candidates[0])]) {
  assert.equal(delivery.buildMediaCandidateSrcSet(invalid, 'card'), undefined,
    'direct/local/unconfigured/recursive paths must not inherit the failed primary srcset');
}
assert.ok(candidates.length <= 9, 'independent sources remain bounded with two configured media origins');
assert.equal(candidates.length, new Set(candidates).size);
const mislabeled = {
  extraLarge: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/small/known.jpg',
  large: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/known.jpg',
  original: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/known.jpg',
};
const repaired = service.getImageCandidates(mislabeled, 'compact', { preset: 'card' });
assert.equal(new URL(repaired[0]).searchParams.get('url'), mislabeled.original,
  'a field named extraLarge cannot promote a known thumbnail above an available original');
assert.equal(new URL(repaired[2], 'https://youranimebox.com').searchParams.get('url'), mislabeled.original);
assert.equal(new URL(repaired[2], 'https://youranimebox.com').searchParams.get('optimize'), 'webp');
assert.ok(repaired.indexOf(repaired[2]) < repaired.indexOf(mislabeled.extraLarge));
assert.ok(parseSet(service.getImageMediaSrcSet(mislabeled, 'compact', 'card')).every(x =>
  x.url.searchParams.get('url') === mislabeled.original), 'srcset follows the same reordered source');
const thumbnailOnly = service.getImageCandidates({ extraLarge: mislabeled.extraLarge }, 'compact', { preset: 'card' });
assert.ok(thumbnailOnly.every(value => value.startsWith('/') || value === mislabeled.extraLarge ||
  new URL(value).searchParams.get('url') === mislabeled.extraLarge), 'missing high-resolution URLs are never invented');

// Regression test: real AniList upstream contract and explicit extraLarge
// AniList GraphQL assigns coverImage.extraLarge to /cover/large/ (original) and
// coverImage.large to /cover/medium/ (thumbnail). The candidate chain must prioritize
// the best resolution (/cover/large/) over the downscaled thumbnail (/cover/medium/).
const realAnilistCover = {
  extraLarge: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx20-dE6UHbFFg1A5.jpg',
  large: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx20-dE6UHbFFg1A5.jpg',
  medium: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/small/bx20-dE6UHbFFg1A5.jpg',
};
const realCandidates = service.getImageCandidates(realAnilistCover, 'compact', { preset: 'card' });
assert.equal(new URL(realCandidates[0], 'https://youranimebox.com').searchParams.get('url'), realAnilistCover.extraLarge,
  'real AniList coverImage.extraLarge (/cover/large/) must be prioritized over downscaled thumbnail (/cover/medium/)');
assert.ok(realCandidates.indexOf(realCandidates[0]) < realCandidates.indexOf(realAnilistCover.large));

// Also verify that if a provider/mirror supplies a distinct /cover/extraLarge/ path, it is prioritized above /cover/large/
const distinctExtraLarge = {
  extraLarge: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/extraLarge/anime1.jpg',
  large: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/anime1.jpg',
  medium: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/anime1.jpg',
};
const qualityCandidates = service.getImageCandidates(distinctExtraLarge, 'compact', { preset: 'card' });
assert.equal(new URL(qualityCandidates[0], 'https://youranimebox.com').searchParams.get('url'), distinctExtraLarge.extraLarge,
  'distinct extraLarge path must be preferred over large for card preset');
assert.ok(qualityCandidates.indexOf(qualityCandidates[0]) < qualityCandidates.indexOf(distinctExtraLarge.large));


async function verifyJikanPosterRedirect() {
// The reserved MAL fallback must resolve through the existing cached Jikan route,
// then hand the browser to the strict image proxy instead of a non-existent path.
{
  const route = load('app/api/jikan/anime/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/public-result-cache': {
      createPublicResultCache: () => async (_key, loader) => loader(new AbortController().signal),
    },
    '@/lib/edge-cache-policy': {
      privateNoStoreHeaders: () => ({ 'Cache-Control': 'no-store' }),
      publicApiCacheHeaders: () => ({ 'Cache-Control': 'public, max-age=86400' }),
    },
  });
  const originalFetch = global.fetch;
  let upstreamCalls = 0;
  global.fetch = async (url, options) => {
    upstreamCalls++;
    assert.equal(String(url), 'https://api.jikan.moe/v4/anime/20');
    assert.ok(options.signal);
    return Response.json({ data: { images: { webp: {
      large_image_url: 'https://cdn.myanimelist.net/images/anime/1/large.jpg',
      image_url: 'https://cdn.myanimelist.net/images/anime/1/preview.jpg',
    } } } });
  };
  try {
    const nextUrl = new URL('https://youranimebox.com/api/jikan/anime?malId=20&format=image');
    const response = await route.GET({ nextUrl, url: nextUrl.href, signal: new AbortController().signal });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('x-animebox-poster-recovery'), 'jikan-mal');
    const target = new URL(response.headers.get('location'));
    assert.equal(target.origin, 'https://youranimebox.com');
    assert.equal(target.pathname, '/api/image');
    assert.equal(target.searchParams.get('url'), 'https://cdn.myanimelist.net/images/anime/1/large.jpg');
    assert.equal(target.searchParams.get('fallback'), 'error');
    assert.equal(target.searchParams.get('optimize'), 'webp');
    assert.equal(upstreamCalls, 1);

    const jsonUrl = new URL('https://youranimebox.com/api/jikan/anime?malId=20');
    const jsonResponse = await route.GET({ nextUrl: jsonUrl, url: jsonUrl.href, signal: new AbortController().signal });
    assert.deepEqual(await jsonResponse.json(), {
      original: 'https://cdn.myanimelist.net/images/anime/1/large.jpg',
      preview: 'https://cdn.myanimelist.net/images/anime/1/preview.jpg',
    });

    const invalidUrl = new URL('https://youranimebox.com/api/jikan/anime?malId=0&format=image');
    const invalidResponse = await route.GET({ nextUrl: invalidUrl, url: invalidUrl.href, signal: new AbortController().signal });
    assert.equal(invalidResponse.status, 400);
    assert.equal(upstreamCalls, 2, 'invalid MAL ids must not call Jikan');
  } finally {
    global.fetch = originalFetch;
  }
}

}

// Actual mounted components: onError must switch BOTH src and srcset. Neither
// picture source may keep pointing at the failed primary, including auto mode.
global.window = { innerHeight: 900, innerWidth: 1200, setTimeout, clearTimeout,
  requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
  addEventListener() {}, removeEventListener() {} };
global.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
Object.defineProperty(global, 'navigator', { value: { onLine: true }, configurable: true });
const health = {
  getMediaEdgeRetryAfterMs: () => 0, getMediaEdgeHealthRevision: () => 0,
  getMediaEdgeHealthServerRevision: () => 0, isMediaEdgeBlocked: () => false,
  isAnimeBoxMediaRequest: x => x.startsWith('https://media.') || x.startsWith('https://ru-media.'),
  reportMediaEdgeFailure() {}, reportMediaEdgeSuccess() {}, subscribeMediaEdgeHealth: () => () => {},
};
async function mounted(file, props) {
  const Component = load(file, {
    '@/lib/image-service': service,
    '@/lib/media-warmup-client': { observeNearViewportMedia: () => () => {} },
    '@/lib/media-edge-health-client': health,
  }).default;
  let tree;
  await act(async () => { tree = create(React.createElement(Component, props), {
    createNodeMock: element => element.type === 'img' ? { complete: false }
      : { getBoundingClientRect: () => ({ top: 10, bottom: 200, left: 10, right: 200 }) },
  }); });
  const img = () => tree.root.findByType('img');
  assert.equal(new URL(img().props.src).origin, 'https://media.youranimebox.com');
  const failedPrimaryLoad = img().props.onLoad;
  await act(async () => img().props.onError());
  await act(async () => failedPrimaryLoad({ currentTarget: { naturalWidth: 600, naturalHeight: 900 } }));
  assert.match(img().props.className, /opacity-0/, 'late primary completion cannot mark the fallback loaded');
  assert.equal(new URL(img().props.src).origin, 'https://ru-media.test');
  assert.ok(parseSet(img().props.srcSet).every(x => x.url.origin === 'https://ru-media.test'));
  assert.equal(img().props.sizes, '180px');
  for (const source of tree.root.findAllByType('source')) {
    assert.ok(parseSet(source.props.srcSet).every(x => x.url.origin === 'https://ru-media.test'));
  }
  await act(async () => img().props.onError());
  assert.ok(img().props.src.startsWith('/api/image?'), 'same best-original recovery stays server-side');
  assert.equal(new URL(img().props.src, 'https://youranimebox.com').searchParams.get('url'), poster.fallbackUrls[0],
    'an independent known poster must precede a retry against AniList');
  assert.equal(new URL(img().props.src, 'https://youranimebox.com').searchParams.get('optimize'), 'webp');
  assert.equal(img().props.srcSet, undefined);
  assert.equal(tree.root.findAllByType('source').length, 0, 'picture cannot revive failed primary on raw/proxy recovery');
  const previousLoad = img().props.onLoad;
  const replacement = { ...props, image: { ...poster, extraLarge: poster.extraLarge + '?title=2' },
    sources: [poster.extraLarge + '?title=2', ...poster.fallbackUrls] };
  await act(async () => tree.update(React.createElement(Component, replacement)));
  assert.equal(new URL(img().props.src).origin, 'https://media.youranimebox.com');
  await act(async () => previousLoad({ currentTarget: { naturalWidth: 600, naturalHeight: 900 } }));
  assert.match(img().props.className, /opacity-0/, 'previous title completion cannot mark the new title loaded');
  await act(async () => tree.update(React.createElement(Component, props)));
  assert.equal(new URL(img().props.src).origin, 'https://media.youranimebox.com', 'A -> B -> A resets source selection');
  await act(async () => tree.unmount());
}
(async () => {
  await verifyJikanPosterRedirect();
  await mounted('components/AnimeImage.tsx', { image: poster, sourcePreference: 'compact', preset: 'card',
    quality: 70, sizes: '180px', loading: 'lazy', format: 'auto' });
  await mounted('components/AnimeImageCascade.tsx', { sources: [poster.extraLarge, ...poster.fallbackUrls],
    quality: 80, sizes: '180px', loading: 'lazy', preset: 'large' });

  async function verifyJikanFallback(file) {
    const Component = load(file, {
      '@/lib/image-service': service,
      '@/lib/media-warmup-client': { observeNearViewportMedia: () => () => {} },
      '@/lib/media-edge-health-client': health,
    }).default;
    const input = file.endsWith('AnimeImage.tsx')
      ? { image: { extraLarge: 'https://s4.anilist.co/only.jpg' }, malId: 20, loading: 'eager' }
      : { sources: ['https://s4.anilist.co/only.jpg'], malId: 20, loading: 'eager' };
    let fallbackTree;
    await act(async () => { fallbackTree = create(React.createElement(Component, input), {
      createNodeMock: element => element.type === 'img' ? { complete: false }
        : { getBoundingClientRect: () => ({ top: 10, bottom: 200, left: 10, right: 200 }) },
    }); });
    const currentImage = () => fallbackTree.root.findByType('img');
    assert.ok(currentImage().props.src.startsWith('https://media.youranimebox.com/'));
    await act(async () => currentImage().props.onError());
    assert.ok(currentImage().props.src.startsWith('https://ru-media.test/'));
    await act(async () => currentImage().props.onError());
    assert.equal(currentImage().props.src, '/api/jikan/anime?malId=20&format=image');
    await act(async () => fallbackTree.unmount());
  }
  await verifyJikanFallback('components/AnimeImage.tsx');
  await verifyJikanFallback('components/AnimeImageCascade.tsx');

  // The detail-poster retry remains finite after the state consolidation.
  // Use timers controlled by the fixture, without waiting 16 real seconds.
  const savedSet = window.setTimeout, savedClear = window.clearTimeout;
  const pending = new Map(); let timerId = 0;
  window.setTimeout = (fn, delay) => { pending.set(++timerId, { fn, delay }); return timerId; };
  window.clearTimeout = id => pending.delete(id);
  const Cascade = load('components/AnimeImageCascade.tsx', { '@/lib/image-service': service }).default;
  let retryTree;
  await act(async () => { retryTree = create(React.createElement(Cascade, {
    sources: [poster.extraLarge], loading: 'lazy',
  }), { createNodeMock: () => ({ complete: false }) }); });
  const exhaust = async () => {
    for (let step = 0; step < 12; step++) {
      const image = retryTree.root.findByType('img');
      if (image.props.src === '/anime-placeholder.svg') return;
      await act(async () => image.props.onError());
    }
    assert.fail('cascade must reach terminal fallback in a bounded number of errors');
  };
  await exhaust();
  assert.equal(pending.size, 1);
  const [{ fn, delay }] = pending.values(); pending.clear();
  assert.equal(delay, 16000);
  await act(async () => fn());
  assert.ok(retryTree.root.findByType('img').props.src.startsWith('https://media.'));
  await exhaust();
  assert.equal(pending.size, 0, 'a persistent failure stops after one retry');
  await act(async () => retryTree.unmount());
  assert.equal(pending.size, 0, 'unmount removes retry timers');
  window.setTimeout = savedSet; window.clearTimeout = savedClear;

  // The shared observer is still one per module. Only supporting engines get
  // nested scroll margins; legacy engines retain the existing rootMargin path.
  for (const supported of [true, false]) {
    const observers = [];
    global.IntersectionObserver = class {
      constructor(callback, options) { this.callback = callback; this.options = options; observers.push(this); }
      observe() {} unobserve() {}
    };
    if (supported) Object.defineProperty(IntersectionObserver.prototype, 'scrollMargin', { value: '0px' });
    const warmup = load('lib/media-warmup-client.ts', { unused: true });
    const first = {}, second = {}, calls = [];
    const cleanA = warmup.observeNearViewportMedia(first, value => calls.push(value));
    const cleanB = warmup.observeNearViewportMedia(second, value => calls.push(value));
    assert.equal(observers.length, 1, 'posters share a single observer');
    const [, right, , left] = observers[0].options.rootMargin.split(' ');
    assert.equal(observers[0].options.scrollMargin, supported ? `0px ${right} 0px ${left}` : undefined,
      'nested warmup must not expand the vertical network window');
    observers[0].callback([{ target: first, isIntersecting: false }]);
    assert.equal(calls.length, 0, 'far posters stay deferred');
    observers[0].callback([{ target: first, isIntersecting: true }, { target: first, isIntersecting: true }]);
    assert.deepEqual(calls, ['warm'], 'each near poster is released only once');
    cleanA(); cleanB();
  }
  delete global.IntersectionObserver;
  for (const file of ['components/AnimeCard.tsx', 'components/SmartRecommendationCard.tsx']) {
    assert.match(fs.readFileSync(file, 'utf8'), /quality=\{70\}/, 'visible cards use the canonical q70 variant');
  }
  const recoveryPolicy = fs.readFileSync('lib/use-visible-image-recovery.ts', 'utf8');
  assert.match(recoveryPolicy, /VISIBLE_IMAGE_PASS_BUDGET_MS = 40_000/);
  console.log('PASS poster fidelity: independent-provider ordering, Jikan fallback, DPR originals, fallback srcsets and shared nested-scroll warmup.');
})().catch(error => { console.error(error); process.exitCode = 1; });
