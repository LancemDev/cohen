/**
 * Bump this whenever scoring, thresholds, or evidence extraction changes in a
 * way that would make previously cached verdicts wrong. Cached verdicts from an
 * older version are ignored instead of being served for days.
 */
export const ALGORITHM_VERSION = 3;
