// ─── Official World Golf Ranking (OWGR) ──────────────────────────────────────
// Source: owgr.com public API (free, no key; often blocked in server envs).
// There is deliberately NO LLM fallback: an AI "best estimate" of a rank is
// invented data, and a wrong rank in the draft room is worse than no rank.
// When owgr.com returns nothing usable, rankings stay missing — the UI shows
// "—" and sorts unranked players to the bottom.
// Rankings update weekly; results are cached at the odds-route level.

import { playerKey } from './odds';

export interface OwgrEntry {
  rank: number;
  name: string;
  key: string;
}

// ─── owgr.com ────────────────────────────────────────────────────────────────
const OWGR_URL =
  'https://www.owgr.com/api/ranking?pageNo=1&pageSize=500&countryCode=&playerName=';

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.owgr.com/ranking',
  Origin: 'https://www.owgr.com',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseOwgrResponse(data: any): OwgrEntry[] {
  const list =
    data?.playerRankings ??
    data?.rankings ??
    data?.players ??
    (Array.isArray(data) ? data : null);
  if (!Array.isArray(list)) return [];

  const entries: OwgrEntry[] = [];
  for (const item of list) {
    const rank =
      item.currentRank ?? item.rank ?? item.rankingPosition ?? item.position;
    const name =
      item.name ??
      item.playerName ??
      (item.firstName && item.lastName ? `${item.firstName} ${item.lastName}` : null);
    if (!rank || !name || typeof rank !== 'number') continue;
    entries.push({ rank, name, key: playerKey(name) });
  }
  return entries;
}

async function fetchFromOwgrCom(): Promise<OwgrEntry[] | null> {
  try {
    const res = await fetch(OWGR_URL, { headers: BROWSER_HEADERS, cache: 'no-store' });
    if (!res.ok) {
      console.warn(`[OWGR] owgr.com returned HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    const entries = parseOwgrResponse(data);
    if (entries.length < 10) return null;
    console.log(`[OWGR] owgr.com: fetched ${entries.length} rankings`);
    return entries;
  } catch (e) {
    console.warn('[OWGR] owgr.com fetch error:', e);
    return null;
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────
// Returns live OWGR from owgr.com, or null when it is unavailable — callers
// keep whatever rankings they already have (static seed) and treat the rest
// as unranked. No invented ranks, ever.
export async function fetchOwgrRankings(): Promise<OwgrEntry[] | null> {
  // owgr.com (free, full list)
  const owgrResult = await fetchFromOwgrCom();
  if (owgrResult && owgrResult.length >= 10) return owgrResult;

  return null;
}

// ─── Build lookup map: playerKey → rank ──────────────────────────────────────
export function buildOwgrLookup(entries: OwgrEntry[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const e of entries) {
    map.set(e.key, e.rank);
  }
  return map;
}
