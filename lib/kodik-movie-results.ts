export type KodikMovieCandidate = {
  id?: string | null;
  link?: string | null;
  title?: string | null;
  title_orig?: string | null;
  other_title?: string | null;
  year?: number | string | null;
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


function normalizeKodikTitle(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[ё]/g, 'е')
    .replace(/[’'"`]/g, '')
    .replace(/[^\\p{L}\\p{N}]+/gu, ' ')
    .trim()
    .replace(/\\s+/g, ' ');
}

/**
 * Title search is deliberately strict: Kodik warns that title queries may
 * return unrelated materials. Accept only an exact normalized alias, and
 * reject an explicit year mismatch when both sides provide a year.
 */
export function matchesKodikMovieTitle(
  item: KodikMovieCandidate,
  expectedTitles: readonly string[],
  expectedYear?: number | null,
): boolean {
  const aliases = new Set(
    expectedTitles
      .filter((value) => typeof value === 'string' && value.trim().length > 0)
      .map(normalizeKodikTitle)
      .filter(Boolean),
  );
  if (aliases.size === 0) return false;

  const candidateTitles = [item.title, item.title_orig, item.other_title]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .flatMap((value) => value.split(/[\\/|;]/))
    .map(normalizeKodikTitle);

  if (!candidateTitles.some((value) => aliases.has(value))) return false;

  const candidateYear = Number(item.year);
  const knownCandidateYear = Number.isSafeInteger(candidateYear) && candidateYear > 1800
    ? candidateYear
    : null;
  const knownExpectedYear = Number.isSafeInteger(expectedYear) && Number(expectedYear) > 1800
    ? Number(expectedYear)
    : null;

  return !knownCandidateYear || !knownExpectedYear || knownCandidateYear === knownExpectedYear;
}
