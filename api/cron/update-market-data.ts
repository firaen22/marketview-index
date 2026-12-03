import { redis } from '../../lib/redis.js';
import {
  fetchAllIndices, mergeCarriedForward, readLastGood,
  CACHE_KEY, LAST_GOOD_KEY, LAST_GOOD_TTL_SECONDS, EXPECTED_INDEX_COUNT,
} from '../market-data.js';

// Deliberately a subset of VALID_RANGES: pre-warming all seven would multiply
// this cron's Yahoo fan-out past the function timeout. The extra ranges
// (1W/6M/5Y) fetch live on first request and then sit in Redis for an hour.
const RANGES = ['1M', '3M', 'YTD', '1Y'];

export default async function handler(req: any, res: any) {
  const authHeader = req.headers.authorization;
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  if (!redis) {
    return res.status(200).json({ success: false, error: 'Redis not configured; nothing to pre-warm.' });
  }

  const results: Record<string, { success: boolean; count?: number; error?: string }> = {};
  for (const range of RANGES) {
    try {
      const fresh = await fetchAllIndices(range);
      if (!Array.isArray(fresh) || fresh.length === 0) {
        throw new Error('No valid market data returned');
      }
      // This cron fires at 01:30, hours after the hourly cache expired, so it
      // was exactly where a still-failing symbol fell out: nothing to carry it
      // from, and the payload written here — the one the morning presentation
      // opens on — was one tile short, with no Delayed badge because there was
      // no tile to badge. Carry from last_good, as api/market-data.ts does.
      const lastGood = await readLastGood(range);
      const data = Array.isArray(lastGood?.data)
        ? mergeCarriedForward(fresh, lastGood.data)
        : fresh;
      // Same contract as api/market-data.ts: synthesized (estimated) entries
      // must never be cached — skipping the write keeps whatever clean data
      // is already in Redis instead of overwriting it for an hour.
      if (data.some((item: any) => item.estimated === true)) {
        throw new Error('Market data contains estimated entries; not caching');
      }
      // Same completeness gate as api/market-data.ts: a symbol with neither
      // quote nor chart (and nothing in last_good) is dropped, not estimated,
      // so without this a payload with a hole would be cached for an hour.
      if (data.length !== EXPECTED_INDEX_COUNT) {
        throw new Error(`Market data incomplete (${data.length}/${EXPECTED_INDEX_COUNT}); not caching`);
      }
      const payload = {
        success: true,
        source: 'cron_updated_cache',
        timestamp: new Date().toISOString(),
        data,
      };
      await redis.set(`${CACHE_KEY}_${range}`, JSON.stringify(payload), { ex: 3600 });
      await redis.set(`${LAST_GOOD_KEY}_${range}`, JSON.stringify(payload), { ex: LAST_GOOD_TTL_SECONDS });
      results[range] = { success: true, count: data.length };
    } catch (error: any) {
      console.error(`Cron pre-warm failed for range ${range}:`, error);
      results[range] = { success: false, error: error?.message || 'Unknown error' };
    }
  }

  // Partial success is not a failed invocation: a 500 here would page on one
  // flaky range even though the others were cached. Reserve 5xx for total loss.
  const allOk = Object.values(results).every(r => r.success);
  const anyOk = Object.values(results).some(r => r.success);
  return res.status(anyOk ? 200 : 500).json({ success: allOk, results });
}
