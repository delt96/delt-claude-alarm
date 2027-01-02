/** Counts what is a number and leaves out the rest; undefined when nothing is. */
export function sumTokens(...counts: unknown[]): number | undefined {
  const known = counts.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  return known.length ? known.reduce((sum, n) => sum + n, 0) : undefined;
}
