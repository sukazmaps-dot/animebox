import type { PlayerProviderKey } from '@/types/player-source-policy';

export function isMovieFormat(format: unknown): boolean {
  return typeof format === 'string' && format.trim().toUpperCase() === 'MOVIE';
}

/**
 * Movies are opened through episode 1 for route compatibility, but Kodik's
 * catalogue is episodic-only. Keep it out of movie discovery and let the
 * direct/video-file providers decide whether a playable film exists.
 */
export function providersForFormat(
  format: unknown,
  providers: readonly PlayerProviderKey[],
): PlayerProviderKey[] {
  return isMovieFormat(format)
    ? providers.filter((provider) => provider !== 'kodik')
    : [...providers];
}

/** A movie may enter discovery without an episode-catalogue confirmation. */
export function canOpenTitlePlayer(
  format: unknown,
  availabilityStatus: unknown,
): boolean {
  return isMovieFormat(format) || availabilityStatus === 'available';
}
