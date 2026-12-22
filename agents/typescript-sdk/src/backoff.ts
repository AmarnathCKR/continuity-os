/**
 * The wait before a retry, counted from 0: random, up to a limit that doubles each time and is capped. Random
 * from zero, so that producers that failed together do not return together.
 */
export const backoffMs = (
  retry: number,
  baseMs: number,
  maxMs: number,
  random: number = Math.random(),
): number => random * Math.min(maxMs, baseMs * 2 ** retry);
