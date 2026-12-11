export function isMovieFormat(format: unknown): boolean {
  return typeof format === 'string' && format.trim().toUpperCase() === 'MOVIE';
}

/** A movie may enter discovery without an episodic-catalogue confirmation. */
export function canOpenTitlePlayer(
  format: unknown,
  availabilityStatus: unknown,
): boolean {
  return isMovieFormat(format) || availabilityStatus === 'available';
}
