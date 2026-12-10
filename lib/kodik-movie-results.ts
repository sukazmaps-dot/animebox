export type KodikMovieCandidate = {
  id?: string | null;
  link?: string | null;
};

/**
 * Kodik stores standalone anime films as movie-* entries with /video/ embeds.
 * Serial entries use serial-* ids and /serial/ embeds; they must not be
 * mistaken for one-shot movies merely because last_episode is absent.
 */
export function isKodikMovieResult(
  item: KodikMovieCandidate,
): boolean {
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const link = typeof item.link === 'string' ? item.link.trim() : '';

  return (
    /^movie-\d+$/i.test(id) ||
    /\/video\/\d+\//i.test(link)
  );
}

export function filterKodikMovieResults<T extends KodikMovieCandidate>(
  results: readonly T[],
): T[] {
  return results.filter(isKodikMovieResult);
}
