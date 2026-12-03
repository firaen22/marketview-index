import { beforeEach, describe, expect, it, vi } from 'vitest';

const redisState = vi.hoisted(() => ({
    set: vi.fn(),
}));
const marketState = vi.hoisted(() => ({
    fetchAllIndices: vi.fn(),
    readLastGood: vi.fn(),
    expectedCount: 1,
}));

vi.mock('../../lib/redis.js', () => ({
    get redis() {
        return redisState;
    },
}));
vi.mock('../market-data.js', () => ({
    CACHE_KEY: 'global_market_cache_yfinance_v2',
    LAST_GOOD_KEY: 'global_market_last_good_v2',
    LAST_GOOD_TTL_SECONDS: 7 * 24 * 3600,
    get EXPECTED_INDEX_COUNT() {
        return marketState.expectedCount;
    },
    fetchAllIndices: marketState.fetchAllIndices,
    readLastGood: marketState.readLastGood,
    // Faithful-enough stand-in: cached rows for symbols missing from `fresh`
    // are appended, badged stale. The real one also filters by INDICES_TO_FETCH
    // and renderability; that is covered by the market-data tests.
    mergeCarriedForward: (fresh: any[], cached: any[]) => [
        ...fresh,
        ...cached.filter((c) => !fresh.some((f) => f.symbol === c.symbol)).map((c) => ({ ...c, stale: true })),
    ],
}));

const hourlyWrites = () => redisState.set.mock.calls.filter((c) => String(c[0]).startsWith('global_market_cache_yfinance_v2'));

const { default: handler } = await import('./update-market-data');

function makeRes() {
    const res: any = {
        statusCode: 0,
        body: undefined,
        status: vi.fn((status: number) => {
            res.statusCode = status;
            return res;
        }),
        json: vi.fn((body: unknown) => {
            res.body = body;
            return res;
        }),
    };
    return res;
}

async function call(authorization?: string) {
    const res = makeRes();
    await handler({ headers: authorization === undefined ? {} : { authorization } }, res);
    return res;
}

describe('update-market-data cron', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        process.env.CRON_SECRET = 'cron-secret';
        redisState.set.mockReset().mockResolvedValue('OK');
        marketState.fetchAllIndices.mockReset();
        marketState.readLastGood.mockReset().mockResolvedValue(null);
        marketState.expectedCount = 1;
    });

    it.each([undefined, 'Bearer wrong-secret'])('rejects missing or wrong CRON_SECRET authorization (%s)', async authorization => {
        const res = await call(authorization);
        expect(res.statusCode).toBe(401);
        expect(res.body).toEqual({ success: false, error: 'Unauthorized' });
        expect(marketState.fetchAllIndices).not.toHaveBeenCalled();
    });

    it('rejects requests when CRON_SECRET is not configured', async () => {
        delete process.env.CRON_SECRET;

        const res = await call('Bearer cron-secret');

        expect(res.statusCode).toBe(401);
        expect(res.body).toEqual({ success: false, error: 'Unauthorized' });
    });

    it('does not overwrite cache when every upstream range returns zero rows', async () => {
        marketState.fetchAllIndices.mockResolvedValue([]);

        const res = await call('Bearer cron-secret');

        expect(res.statusCode).toBe(500);
        expect(res.body.success).toBe(false);
        expect(Object.values(res.body.results).every((entry: any) => entry.success === false)).toBe(true);
        expect(redisState.set).not.toHaveBeenCalled();
    });

    it('does not cache ranges containing estimated (synthesized) entries', async () => {
        marketState.fetchAllIndices.mockImplementation(async (range: string) => {
            if (range === '1M') return [{ symbol: 'A' }, { symbol: 'B', estimated: true }];
            return [{ symbol: range }];
        });

        const res = await call('Bearer cron-secret');

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(false);
        expect(res.body.results['1M']).toMatchObject({ success: false });
        expect(hourlyWrites()).toHaveLength(3);
        expect(redisState.set).not.toHaveBeenCalledWith(
            'global_market_cache_yfinance_v2_1M',
            expect.anything(),
            expect.anything(),
        );
    });

    it('carries a still-failing symbol from last_good into the pre-warmed cache', async () => {
        // This cron fires at 01:30, hours after the hourly cache expired, so it
        // was exactly where a failing symbol fell out of the morning payload.
        marketState.expectedCount = 2;
        marketState.fetchAllIndices.mockResolvedValue([{ symbol: 'A' }]);
        marketState.readLastGood.mockImplementation(async (range: string) => (
            range === '1M' ? { data: [{ symbol: 'A' }, { symbol: 'B', price: 7 }] } : null
        ));

        const res = await call('Bearer cron-secret');

        expect(res.body.results['1M']).toEqual({ success: true, count: 2 });
        const hourly = hourlyWrites().find((c) => c[0] === 'global_market_cache_yfinance_v2_1M')!;
        expect(JSON.parse(hourly[1]).data).toContainEqual({ symbol: 'B', price: 7, stale: true });
        expect(redisState.set).toHaveBeenCalledWith(
            'global_market_last_good_v2_1M',
            expect.stringContaining('"symbol":"B"'),
            { ex: 7 * 24 * 3600 },
        );
    });

    it('reports partial success and caches only successful ranges', async () => {
        marketState.fetchAllIndices.mockImplementation(async (range: string) => {
            if (range === '3M') throw new Error('upstream failed');
            return [{ symbol: range }];
        });

        const res = await call('Bearer cron-secret');

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(false);
        expect(res.body.results['3M']).toMatchObject({ success: false });
        expect(res.body.results['1M']).toEqual({ success: true, count: 1 });
        expect(hourlyWrites()).toHaveLength(3);
        expect(redisState.set).not.toHaveBeenCalledWith(
            'global_market_cache_yfinance_v2_3M',
            expect.anything(),
            expect.anything(),
        );
    });

    it('does not cache a payload missing a symbol that last_good cannot carry', async () => {
        // A symbol with neither quote nor chart is dropped, not estimated, so
        // only a count check stops the hole being cached for an hour.
        marketState.expectedCount = 2;
        marketState.fetchAllIndices.mockImplementation(async (range: string) => (
            range === '1M' ? [{ symbol: 'A' }] : [{ symbol: 'A' }, { symbol: 'B' }]
        ));

        const res = await call('Bearer cron-secret');

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(false);
        expect(res.body.results['1M']).toMatchObject({ success: false });
        expect(res.body.results['1M'].error).toMatch(/incomplete \(1\/2\)/);
        expect(hourlyWrites()).toHaveLength(3);
        expect(redisState.set).not.toHaveBeenCalledWith(
            'global_market_cache_yfinance_v2_1M', expect.anything(), expect.anything(),
        );
        expect(redisState.set).not.toHaveBeenCalledWith(
            'global_market_last_good_v2_1M', expect.anything(), expect.anything(),
        );
    });
});
