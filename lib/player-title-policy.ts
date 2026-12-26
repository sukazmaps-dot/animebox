export function isMovieFormat(format: unknown): boolean {
  return typeof format === 'string' && ['MOVIE', 'ФИЛЬМ'].includes(format.trim().toUpperCase());
}

/** A movie may enter discovery without an episodic-catalogue confirmation. */
export function canOpenTitlePlayer(
  format: unknown,
  availabilityStatus: unknown,
): boolean {
  return isMovieFormat(format) || availabilityStatus === 'available';
}
