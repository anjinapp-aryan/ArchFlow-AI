import { AWS_SERVICES } from "./catalog.ts";
import type { AwsServiceEntry } from "./types.ts";

/**
 * Deterministic service search for the editor palette. Matches the query against each entry's id
 * (with and without the `aws.` prefix), short name, full name and aliases, case-insensitively.
 * Ranking (higher first): exact match, prefix match, word-prefix match, substring match, all
 * query words found; short name and aliases weigh slightly more than the long name. Ties keep
 * catalogue order. Same input always gives the same output.
 */

const normalize = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[()]/g, " ")
    .replace(/[\s_/]+/g, " ")
    .trim();

interface Indexed {
  readonly entry: AwsServiceEntry;
  readonly order: number;
  /** [text, weight] pairs. */
  readonly fields: readonly (readonly [string, number])[];
}

const INDEX: readonly Indexed[] = AWS_SERVICES.map((entry, order) => {
  const bare = entry.id.replace(/^aws\./, "");
  const fields: [string, number][] = [
    [normalize(entry.shortName), 1.0],
    [normalize(bare), 1.0],
    [normalize(bare.replace(/[.-]/g, " ")), 0.95],
    [normalize(entry.id), 0.9],
    [normalize(entry.name), 0.85],
    ...entry.aliases.map((a): [string, number] => [normalize(a), 0.95]),
  ];
  return { entry, order, fields };
});

const fieldScore = (text: string, q: string, words: readonly string[]): number => {
  if (text === q) return 100;
  if (text.startsWith(q)) return 80;
  if (text.split(/[\s.-]+/).some((w) => w.startsWith(q))) return 60;
  if (text.includes(q)) return 40;
  if (words.length > 1 && words.every((w) => text.includes(w))) return 30;
  return 0;
};

/**
 * Services matching `query`, best first, at most `limit` (default 20). An empty query returns
 * the first `limit` services in catalogue order.
 */
export const searchServices = (query: string, limit = 20): AwsServiceEntry[] => {
  const max = Math.max(0, Math.floor(limit));
  const q = normalize(query);
  if (q === "") return AWS_SERVICES.slice(0, max);
  const words = q.split(" ").filter((w) => w !== "");
  const scored: { entry: AwsServiceEntry; order: number; score: number }[] = [];
  for (const item of INDEX) {
    let best = 0;
    for (const [text, weight] of item.fields) {
      const s = fieldScore(text, q, words) * weight;
      if (s > best) best = s;
    }
    if (best > 0) scored.push({ entry: item.entry, order: item.order, score: best });
  }
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.slice(0, max).map((s) => s.entry);
};
