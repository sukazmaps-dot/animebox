'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

const source = fs.readFileSync('lib/player-title-policy.ts', 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
  reportDiagnostics: true,
});
assert.equal(compiled.diagnostics?.length ?? 0, 0, 'movie playback policy must transpile');

const moduleRef = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputText)(
  () => { throw new Error('unexpected runtime import'); },
  moduleRef,
  moduleRef.exports,
);
const { isMovieFormat, canOpenTitlePlayer, providersForFormat } = moduleRef.exports;

assert.equal(isMovieFormat('MOVIE'), true);
assert.equal(isMovieFormat('movie'), true);
assert.equal(isMovieFormat('TV'), false);
assert.equal(canOpenTitlePlayer('MOVIE', 'unavailable'), true,
  'a movie must enter source discovery even when the episodic catalogue has no entry');
assert.equal(canOpenTitlePlayer('TV', 'unavailable'), false,
  'series must still require a confirmed playable episode');
assert.deepEqual(
  providersForFormat('MOVIE', ['direct', 'kodik', 'aniliberty']),
  ['direct', 'aniliberty'],
  'Kodik must not be queried for movies',
);
assert.deepEqual(
  providersForFormat('TV', ['direct', 'kodik', 'aniliberty']),
  ['direct', 'kodik', 'aniliberty'],
  'series provider order must remain unchanged',
);

const controls = fs.readFileSync('components/AnimeDetailControls.tsx', 'utf8');
const episodePage = fs.readFileSync('components/AnimeEpisodePage.tsx', 'utf8');
const detailPage = fs.readFileSync('app/anime/[slug]/page.tsx', 'utf8');
const deferred = fs.readFileSync('components/DeferredAppEnhancements.tsx', 'utf8');
const rewards = fs.readFileSync('components/profile/ProfileRewardsPanel.tsx', 'utf8');

assert(controls.includes('canOpenTitlePlayer('), 'detail-page watch gate must use movie policy');
assert(controls.includes("'Смотреть фильм'"), 'movie CTA must identify the movie');
assert(controls.includes('if (isMovie) return;'), 'movie must not fetch episodic availability');
assert(episodePage.includes('providersForFormat('), 'player source discovery must apply format policy');
assert(episodePage.includes('Полнометражный фильм'), 'movie player shell must not show an episode selector');
assert(detailPage.includes('!playbackRestricted && !isMovie'), 'movie detail page must not render the series list');
assert(!deferred.includes('SeasonRewardClaimModal'), 'league reward modal must not auto-mount globally');
assert(!deferred.includes('leaderboardRewardReady'), 'league reward modal timer must be removed');
assert(rewards.includes("body: JSON.stringify({ action: 'claim', rewardId: reward.id })"),
  'manual prize claiming must remain available in Profile Rewards');

console.log('PASS movie playback: movie entry bypasses episodic gate, Kodik is skipped, series policy is unchanged, reward claim remains manual.');
