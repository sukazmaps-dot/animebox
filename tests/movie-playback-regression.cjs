'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

function loadTypeScriptModule(fileName) {
  const source = fs.readFileSync(fileName, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  });
  assert.equal(compiled.diagnostics?.length ?? 0, 0, fileName + ' must transpile');
  const moduleRef = { exports: {} };
  new Function('require', 'module', 'exports', compiled.outputText)(
    () => { throw new Error('unexpected runtime import'); },
    moduleRef,
    moduleRef.exports,
  );
  return moduleRef.exports;
}

const { isMovieFormat, canOpenTitlePlayer } =
  loadTypeScriptModule('lib/player-title-policy.ts');
const {
  isKodikMovieResult,
  filterKodikMovieResults,
} = loadTypeScriptModule('lib/kodik-movie-results.ts');

assert.equal(isMovieFormat('MOVIE'), true);
assert.equal(isMovieFormat('movie'), true);
assert.equal(isMovieFormat('TV'), false);
assert.equal(canOpenTitlePlayer('MOVIE', 'unavailable'), true,
  'a movie must enter source discovery without an episodic-catalogue entry');
assert.equal(canOpenTitlePlayer('TV', 'unavailable'), false,
  'series must still require a confirmed playable episode');

const kodikMovie = {
  id: 'movie-108152',
  type: 'anime',
  link: '//kodik.info/video/108152/869f513fbac154c33b73dcce24187bd2/720p',
};
const kodikSeries = {
  id: 'serial-6647',
  type: 'anime-serial',
  link: '//kodik.info/serial/6647/cd5cb18078eb1d1a96abe338b2ffeb16/720p',
  last_episode: 220,
};
assert.equal(isKodikMovieResult(kodikMovie), true,
  'Kodik movie-* and /video/ entries must be recognized as films');
assert.equal(isKodikMovieResult(kodikSeries), false,
  'Kodik serial-* and /serial/ entries must not be treated as films');
assert.deepEqual(filterKodikMovieResults([kodikMovie, kodikSeries]), [kodikMovie],
  'movie filtering must keep video embeds and reject series embeds');

const controls = fs.readFileSync('components/AnimeDetailControls.tsx', 'utf8');
const episodePage = fs.readFileSync('components/AnimeEpisodePage.tsx', 'utf8');
const detailPage = fs.readFileSync('app/anime/[slug]/page.tsx', 'utf8');
const kodikRoute = fs.readFileSync('app/api/players/kodik/route.ts', 'utf8');
const kodikAvailability = fs.readFileSync('lib/kodik-episode-availability.ts', 'utf8');
const deferred = fs.readFileSync('components/DeferredAppEnhancements.tsx', 'utf8');
const rewards = fs.readFileSync('components/profile/ProfileRewardsPanel.tsx', 'utf8');

assert(controls.includes('canOpenTitlePlayer('), 'detail-page watch gate must use movie policy');
assert(controls.includes("'Смотреть фильм'"), 'movie CTA must identify the movie');
assert(controls.includes('if (isMovie) return;'), 'movie must not fetch episodic availability');
assert(episodePage.includes("isMovie ? '&format=MOVIE' : ''"),
  'player request must tell Kodik when the canonical title is a movie');
assert(!episodePage.includes('providersForFormat'),
  'movie discovery must not blanket-disable Kodik');
assert(kodikRoute.includes('filterKodikResultsForMovie(results)'),
  'Kodik movie requests must use the one-shot movie result filter');
assert(kodikRoute.includes('isMovieFormat(movieAnime.format ?? movieAnime.kind)'),
  'movie hint must be verified against canonical AnimeBox metadata');
assert(kodikAvailability.includes('filterKodikMovieResults(playableResults(results))'),
  'Kodik movie filter must only pass playable movie embeds');
assert(episodePage.includes('Полнометражный фильм'),
  'movie player shell must not show an episode selector');
assert(detailPage.includes('!playbackRestricted && !isMovie'),
  'movie detail page must not render the series list');
assert(!deferred.includes('SeasonRewardClaimModal'),
  'league reward modal must not auto-mount globally');
assert(!deferred.includes('leaderboardRewardReady'),
  'league reward modal timer must be removed');
assert(rewards.includes("body: JSON.stringify({ action: 'claim', rewardId: reward.id })"),
  'manual prize claiming must remain available in Profile Rewards');

console.log('PASS movie playback: movie entry bypasses episodic gate, Kodik movie embeds are accepted without last_episode, serial filtering stays separate, and reward claims remain manual.');
