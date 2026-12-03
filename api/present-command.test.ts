import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assistCacheKey } from '../lib/presentAssist';

const redisState = vi.hoisted(() => ({
    current: {
        get: vi.fn(),
        set: vi.fn(),
        incr: vi.fn(),
        ttl: vi.fn(),
        expire: vi.fn(),
        eval: vi.fn(),
        rpush: vi.fn(),
        lrange: vi.fn(),
        lrem: vi.fn(),
        ltrim: vi.fn(),
    } as any,
}));

const nimState = vi.hoisted(() => ({
    callNim: vi.fn(),
    callNimHedged: vi.fn(),
}));

vi.mock('../lib/redis.js', () => ({
    get redis() {
        return redisState.current;
    },
}));

vi.mock('../lib/nim.js', async importOriginal => {
    const actual = await importOriginal<typeof import('../lib/nim.js')>();
    return {
        ...actual,
        getNimApiKeys: () => ['nim-key'],
        callNim: nimState.callNim,
        callNimHedged: nimState.callNimHedged,
    };
});

const {
    default: handler,
    presentAssistImageCacheKey,
    validatePresentAssistDeckKey,
    validatePresentAssistImageBase64,
    validatePresentAssistSlideId,
} = await import('./present-command');

const catalog = [
    { symbol: '^HSI', name: '恒生指數', nameEn: 'Hang Seng Index', group: 'market' },
    { symbol: '^GSPC', name: '標普500', nameEn: 'S&P 500', group: 'market' },
    { symbol: '^IXIC', name: '納斯達克', nameEn: 'Nasdaq Composite', group: 'market' },
    { symbol: '^DJI', name: '道瓊斯', nameEn: 'Dow Jones', group: 'market' },
    { symbol: '^FTSE', name: '富時100', nameEn: 'FTSE 100', group: 'market' },
    { symbol: '^N225', name: '日經225', nameEn: 'Nikkei 225', group: 'market' },
    { symbol: 'QQQ', name: 'Invesco QQQ', nameEn: 'Invesco QQQ', group: 'market' },
    { symbol: 'US10Y', name: '美國十年期債息', nameEn: 'US 10Y Yield', group: 'macro' },
] as const;

function makeReq(partial: any = {}) {
    return {
        method: 'GET',
        headers: {},
        query: {},
        body: undefined,
        socket: { remoteAddress: '127.0.0.1' },
        ...partial,
    };
}

function makeRes() {
    const res: any = {
        statusCode: 0,
        headers: {} as Record<string, string>,
        body: undefined,
        setHeader: vi.fn((name: string, value: string) => {
            res.headers[name] = value;
        }),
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

async function call(req: any) {
    const res = makeRes();
    await handler(req, res);
    return res;
}

function authPost(body: any) {
    return makeReq({ method: 'POST', headers: { 'x-api-key': 'secret' }, body });
}

// Projector reports (st=1) mutate state, so they carry the soft-gate key.
function projectorGet(query: any) {
    return makeReq({ method: 'GET', headers: { 'x-api-key': 'secret' }, query });
}

function lastStoredCommand() {
    return JSON.parse(redisState.current.eval.mock.calls.at(-1)[2][0]);
}

function atFromJson(raw: string | null): number {
    if (!raw) return 0;
    try {
        const o = JSON.parse(raw) as { at?: number };
        return typeof o.at === 'number' ? o.at : 0;
    } catch {
        return 0;
    }
}

function installRedisMemory() {
    const mem = new Map<string, string>();
    return {
        get: vi.fn(async (key: string) => (mem.has(key) ? mem.get(key)! : null)),
        set: vi.fn(async (key: string, value: string) => {
            mem.set(key, value);
            return 'OK';
        }),
        incr: vi.fn().mockResolvedValue(1),
        ttl: vi.fn().mockResolvedValue(60),
        expire: vi.fn().mockResolvedValue(1),
        rpush: vi.fn().mockResolvedValue(1),
        lrange: vi.fn().mockResolvedValue([]),
        lrem: vi.fn().mockResolvedValue(1),
        ltrim: vi.fn().mockResolvedValue('OK'),
        eval: vi.fn(async (script: string, keys: string[], args: string[]) => {
            if (script.includes('incoming_at')) {
                let incoming: { at?: number };
                try {
                    incoming = JSON.parse(args[0]);
                } catch {
                    return 0;
                }
                const storedAt = Math.max(
                    atFromJson(mem.get(keys[0]) ?? null),
                    atFromJson(mem.get(keys[1]) ?? null),
                );
                if ((incoming.at ?? 0) < storedAt) return 0;
                mem.set(keys[0], args[0]);
                mem.set(keys[1], args[0]);
                if (keys[2] && args[3]) {
                    const meta = mem.get(args[3]);
                    if (meta) {
                        try {
                            const appliedJson = args[4];
                            const neu = JSON.parse(appliedJson) as { id: string; at: number };
                            const prev = mem.get(keys[2]);
                            if (prev) {
                                const old = JSON.parse(prev) as { id: string; at: number };
                                if (old.id === neu.id) return 1;
                                if (old.at > neu.at) return 1;
                            }
                            mem.set(keys[2], appliedJson);
                        } catch {
                            // ignore corrupt applied payload
                        }
                    }
                }
                return 1;
            }
            const existing = mem.get(keys[0]);
            if (existing) {
                const parsed = JSON.parse(existing) as { issuedAt?: number };
                if (parsed.issuedAt && parsed.issuedAt > Number(args[1])) return 0;
            }
            mem.set(keys[0], args[0]);
            if (keys[1]) mem.set(keys[1], args[3]);
            return 1;
        }),
        _mem: mem,
    };
}

describe('present-command API handler', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.spyOn(Date, 'now').mockReturnValue(5000);
        process.env.PRESENT_API_KEY = 'secret';
        redisState.current = installRedisMemory();
        nimState.callNim.mockReset();
        nimState.callNimHedged.mockReset();
    });

    it('returns 503 when Redis is not configured', async () => {
        redisState.current = null;

        const res = await call(makeReq({ method: 'GET' }));

        expect(res.statusCode).toBe(503);
        expect(res.body).toEqual({ error: 'Storage not configured' });
        expect(res.headers['Cache-Control']).toBe('no-store');
    });

    it('GET returns the stored executable command or null for corrupt JSON', async () => {
        redisState.current.get.mockImplementation(async (key: string) => key === 'present:cmd:v1' ? JSON.stringify({
            v: 1,
            id: 'cmd-1',
            kind: 'clear',
            symbols: [],
            issuedAt: 5000,
        }) : null);

        let res = await call(makeReq({ method: 'GET' }));

        expect(redisState.current.get).toHaveBeenCalledWith('present:cmd:v1');
        expect(res.statusCode).toBe(200);
        expect(res.body.command.kind).toBe('clear');
        expect(res.body.projector).toBeNull();
        expect(res.headers['Cache-Control']).toBe('no-store');

        redisState.current.get.mockImplementation(async (key: string) => key === 'present:cmd:v1' ? '{bad' : null);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        res = await call(makeReq({ method: 'GET' }));

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            command: null,
            serverTime: expect.any(Number),
            projector: null,
            projectorLast: null,
            applied: null,
            control: null,
            pageCommands: [],
        });
    });

    it('rate-limits GET and does not add CORS headers', async () => {
        redisState.current.incr.mockResolvedValue(91);

        const res = await call(makeReq({ method: 'GET' }));

        expect(res.statusCode).toBe(429);
        expect(res.body).toEqual({ error: 'rate_limited' });
        expect(res.headers['Access-Control-Allow-Origin']).toBeUndefined();
    });

    it('accepts the 90th GET in the rate-limit window', async () => {
        redisState.current.incr.mockResolvedValue(90);

        const res = await call(makeReq({ method: 'GET' }));

        expect(res.statusCode).toBe(200);
    });

    it('GET stores valid projector state and includes it in the response', async () => {
        const res = await call(projectorGet({ st: '1', mode: 'pdf', page: '2', v: '0' }));

        expect(res.statusCode).toBe(200);
        expect(redisState.current.eval).toHaveBeenCalled();
        expect(res.body).toEqual({
            success: true,
            command: null,
            serverTime: 5000,
            projector: { mode: 'pdf', page: 2, v: 0, at: 5000 },
            projectorLast: { mode: 'pdf', page: 2, v: 0, at: 5000, stale: false, ageMs: 0 },
            applied: null,
            control: null,
            pageCommands: [],
        });
    });

    it('GET stores control surface separately from projector state', async () => {
        redisState.current.get.mockResolvedValue(null);

        const res = await call(projectorGet({
            st: '1',
            role: 'control',
            iw: '390',
            ih: '844',
            dpr: '300',
        }));

        expect(res.statusCode).toBe(200);
        expect(redisState.current.set).toHaveBeenCalledWith(
            'present:pcontrol:v1',
            JSON.stringify({
                at: 5000,
                display: { schema: 1, iw: 390, ih: 844, dpr: 3 },
            }),
            { ex: 15 },
        );
        expect(redisState.current.eval).not.toHaveBeenCalled();
        expect(res.body.control.display.iw).toBe(390);
        expect(res.body.projector).toBeNull();
        expect(res.body.projectorLast).toBeNull();
    });

    it('GET stores optional display fields on the projector report', async () => {
        const res = await call(projectorGet({
            st: '1',
            mode: 'index',
            page: '1',
            v: '7',
            iw: '1280',
            ih: '720',
            dpr: '125',
            fw: '631',
            fh: '400',
        }));

        expect(res.statusCode).toBe(200);
        expect(res.body.projector.display).toEqual({ schema: 1, iw: 1280, ih: 720, dpr: 1.25, fw: 631, fh: 400 });
        expect(res.body.projectorLast?.stale).toBe(false);
    });

    it('GET drops invalid display params but still stores core projector state', async () => {
        const res = await call(projectorGet({
            st: '1',
            mode: 'index',
            page: '1',
            v: '7',
            iw: '1280',
            ih: '720',
            dpr: 'not-valid',
        }));

        expect(res.statusCode).toBe(200);
        expect(res.body.projector).toMatchObject({ mode: 'index', page: 1, v: 7, at: 5000 });
        expect(res.body.projector.display).toBeUndefined();
    });

    it('GET ignores invalid projector params and still returns command with projector null', async () => {
        const cases = [
            { st: '1', mode: 'pdf', page: '0', v: '1' },
            { st: '1', mode: 'pdf', page: 'NaN', v: '1' },
            { st: '1', mode: 'evil', page: '1', v: '1' },
            { st: '1', mode: 'pdf', page: '1.5', v: '1' },
        ];

        for (const query of cases) {
            redisState.current.set.mockClear();
            redisState.current.get.mockImplementation(async (key: string) => key === 'present:cmd:v1' ? JSON.stringify({
                v: 1,
                id: 'cmd-1',
                kind: 'clear',
                symbols: [],
                issuedAt: 5000,
            }) : null);

            const res = await call(projectorGet(query));

            expect(res.statusCode).toBe(200);
            expect(redisState.current.set).not.toHaveBeenCalledWith('present:pstate:v1', expect.anything(), expect.anything());
            expect(res.body.command.kind).toBe('clear');
            expect(res.body.projector).toBeNull();
        }
    });

    it('GET returns projector null for corrupt or invalid stored projector state', async () => {
        redisState.current.get.mockImplementation(async (key: string) => {
            if (key === 'present:pstate:v1') return '{bad';
            return null;
        });

        let res = await call(makeReq({ method: 'GET' }));

        expect(res.statusCode).toBe(200);
        expect(res.body.projector).toBeNull();

        redisState.current.get.mockImplementation(async (key: string) => {
            if (key === 'present:pstate:v1') return JSON.stringify({ mode: 'pdf', page: 0, v: 1, at: 5000 });
            return null;
        });

        res = await call(makeReq({ method: 'GET' }));

        expect(res.statusCode).toBe(200);
        expect(res.body.projector).toBeNull();
    });

    it('rejects empty and oversized text before parsing', async () => {
        let res = await call(authPost({ action: 'send', text: '   ', lang: 'en', catalog }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_text' });

        res = await call(authPost({ action: 'send', text: 'x'.repeat(201), lang: 'en', catalog }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_text' });
    });

    it('rejects missing, empty, or invalid catalogs', async () => {
        let res = await call(authPost({ action: 'send', text: 'show hsi', lang: 'en' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_catalog' });

        res = await call(authPost({ action: 'send', text: 'show hsi', lang: 'en', catalog: [] }));
        expect(res.statusCode).toBe(400);

        res = await call(authPost({
            action: 'send',
            text: 'show hsi',
            lang: 'en',
            catalog: [{ symbol: 'X'.repeat(25), name: 'Name', group: 'market' }],
        }));
        expect(res.statusCode).toBe(400);
    });

    it('stores deterministic send and clear commands with TTL', async () => {
        let res = await call(authPost({ action: 'send', text: 'show hsi', lang: 'en', catalog }));

        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({
            v: 1,
            kind: 'chart',
            symbols: ['^HSI'],
            issuedAt: 5000,
        });
        expect(typeof res.body.command.id).toBe('string');
        expect(res.body.command.id.length).toBeGreaterThan(0);
        expect(redisState.current.eval).toHaveBeenCalled();
        expect(lastStoredCommand()).toMatchObject({ kind: 'chart', symbols: ['^HSI'] });

        res = await call(authPost({ action: 'send', text: 'show NDX', lang: 'en', catalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'chart', symbols: ['QQQ'] });
        expect(lastStoredCommand()).toMatchObject({ kind: 'chart', symbols: ['QQQ'] });

        res = await call(authPost({ action: 'clear' }));

        expect(res.statusCode).toBe(200);
        expect(lastStoredCommand()).toMatchObject({
            v: 1,
            kind: 'clear',
            symbols: [],
            issuedAt: 5000,
        });
        expect(lastStoredCommand().id.length).toBeGreaterThan(0);
    });

    it('stores new deterministic free-text commands through action send', async () => {
        const cases = [
            ['page 5', { kind: 'goto', symbols: [], page: 5 }],
            ['jargon on', { kind: 'jargon', symbols: [], on: true }],
            ['auto 30', { kind: 'cycle', symbols: [], on: true, dwellSec: 30 }],
            ['1y', { kind: 'range', symbols: [], range: '1Y' }],
            ['hsi 1y', { kind: 'chart', symbols: ['^HSI'], range: '1Y' }],
        ] as const;

        for (const [text, expected] of cases) {
            redisState.current.set.mockClear();
            const res = await call(authPost({ action: 'send', text, lang: 'en', catalog }));

            expect(res.statusCode).toBe(200);
            expect(res.body.command).toMatchObject({
                v: 1,
                ...expected,
                issuedAt: 5000,
            });
            expect(redisState.current.eval).toHaveBeenCalled();
            expect(lastStoredCommand()).toMatchObject(expected);
        }
    });

    it('enqueues page commands with a validated direction and rejects invalid ones', async () => {
        let res = await call(authPost({ action: 'page', direction: 'next' }));
        expect(res.statusCode).toBe(200);
        // Page commands are RELATIVE and go to the queue, never the single
        // last-writer-wins command slot: rapid taps must all survive.
        expect(redisState.current.set).not.toHaveBeenCalledWith('present:cmd:v1', expect.anything(), expect.anything());
        const enqueued = JSON.parse(redisState.current.rpush.mock.calls.at(-1)[1]);
        expect(redisState.current.rpush.mock.calls.at(-1)[0]).toBe('present:pagecmd:v1');
        expect(enqueued).toMatchObject({
            v: 1,
            kind: 'page',
            symbols: [],
            direction: 'next',
            issuedAt: 5000,
        });
        expect(enqueued.id.length).toBeGreaterThan(0);
        expect(redisState.current.expire).toHaveBeenCalledWith('present:pagecmd:v1', 120);

        res = await call(authPost({ action: 'page', direction: 'prev' }));
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(redisState.current.rpush.mock.calls.at(-1)[1])).toMatchObject({ kind: 'page', direction: 'prev' });

        res = await call(authPost({ action: 'page', direction: 'sideways' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_direction' });

        res = await call(authPost({ action: 'page' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_direction' });
    });

    it('routes text page turns (deterministic and NLU) to the page queue, not the command slot', async () => {
        // Deterministic: "next page" never hits NIM and lands in the queue.
        let res = await call(authPost({ action: 'send', text: 'next page', lang: 'en', catalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'page', direction: 'next' });
        expect(nimState.callNim).not.toHaveBeenCalled();
        expect(redisState.current.set).not.toHaveBeenCalledWith('present:cmd:v1', expect.anything(), expect.anything());
        expect(redisState.current.rpush.mock.calls.at(-1)[0]).toBe('present:pagecmd:v1');
        expect(JSON.parse(redisState.current.rpush.mock.calls.at(-1)[1])).toMatchObject({ kind: 'page', direction: 'next' });

        // NLU fallback: a parsed page intent is enqueued too.
        nimState.callNim.mockResolvedValueOnce(JSON.stringify({ kind: 'page', symbols: [], direction: 'prev' }));
        res = await call(authPost({ action: 'send', text: 'flip backwards somehow', lang: 'en', catalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'page', direction: 'prev' });
        expect(redisState.current.set).not.toHaveBeenCalledWith('present:cmd:v1', expect.anything(), expect.anything());
        expect(JSON.parse(redisState.current.rpush.mock.calls.at(-1)[1])).toMatchObject({ kind: 'page', direction: 'prev' });
    });

    it('reads queued page commands only on the projector poll and skips malformed entries', async () => {
        redisState.current.get.mockResolvedValue(null);
        const pageCmd = (id: string) => JSON.stringify({ v: 1, id, kind: 'page', symbols: [], direction: 'next', issuedAt: 5000 });
        redisState.current.lrange.mockResolvedValue([
            pageCmd('p1'),
            '{bad json',
            JSON.stringify({ v: 1, id: 'not-page', kind: 'clear', symbols: [], issuedAt: 5000 }),
            pageCmd('p2'),
        ]);

        const res = await call(projectorGet({ st: '1', mode: 'pdf', page: '2', v: '0' }));

        expect(res.statusCode).toBe(200);
        expect(redisState.current.lrange).toHaveBeenCalledWith('present:pagecmd:v1', 0, 19);
        expect(res.body.pageCommands.map((c: any) => c.id)).toEqual(['p1', 'p2']);
    });

    it('acknowledges only the page command IDs supplied by the projector', async () => {
        const p1 = JSON.stringify({ v: 1, id: 'p1', kind: 'page', symbols: [], direction: 'next', issuedAt: 5000 });
        const p2 = JSON.stringify({ v: 1, id: 'p2', kind: 'page', symbols: [], direction: 'prev', issuedAt: 5000 });
        redisState.current.get.mockResolvedValue(null);
        redisState.current.lrange
            .mockResolvedValueOnce([p1, p2])
            .mockResolvedValueOnce([p2]);

        const res = await call(projectorGet({ st: '1', mode: 'pdf', page: '2', v: '0', ack: 'p1' }));

        expect(res.statusCode).toBe(200);
        expect(redisState.current.lrem).toHaveBeenCalledWith('present:pagecmd:v1', 1, p1);
        expect(res.body.pageCommands.map((c: any) => c.id)).toEqual(['p2']);
    });

    it('does not drain the page queue for non-projector polls', async () => {
        redisState.current.get.mockResolvedValue(null);

        const res = await call(makeReq({ method: 'GET' }));

        expect(res.statusCode).toBe(200);
        expect(redisState.current.lrange).not.toHaveBeenCalled();
        expect(res.body.pageCommands).toEqual([]);
    });

    it('does not drain the page queue for st=1 polls without a valid projector report', async () => {
        redisState.current.get.mockResolvedValue(null);

        // GET is unauthenticated by design: a bare or malformed st=1 probe
        // must not be able to consume page turns queued for the projector.
        for (const query of [{ st: '1' }, { st: '1', mode: 'evil', page: '1', v: '0' }, { st: '1', mode: 'pdf', page: '0', v: '0' }]) {
            const res = await call(projectorGet(query));
            expect(res.statusCode).toBe(200);
            expect(res.body.pageCommands).toEqual([]);
        }
        expect(redisState.current.lrange).not.toHaveBeenCalled();
    });

    it('treats an unkeyed st=1 probe as a plain poll: no drain, no state write', async () => {
        redisState.current.get.mockImplementation(async (key: string) => {
            if (key === 'present:pstate:v1') return JSON.stringify({ mode: 'slide', page: 1, v: 3, at: 4000 });
            return null;
        });
        redisState.current.lrange.mockResolvedValue([JSON.stringify({ v: 1, id: 'p1', kind: 'page', symbols: [], direction: 'next', issuedAt: 5000 })]);

        // Valid report shape, but no (or wrong) x-api-key: must degrade to a
        // plain read poll instead of consuming page turns / forging state.
        for (const headers of [{}, { 'x-api-key': 'wrong' }]) {
            const res = await call(makeReq({
                method: 'GET',
                headers,
                query: {
                    st: '1',
                    mode: 'pdf',
                    page: '2000',
                    v: '999',
                    lid: '550e8400-e29b-41d4-a716-446655440099',
                },
            }));
            expect(res.statusCode).toBe(200);
            expect(res.body.pageCommands).toEqual([]);
            // Stored state is served, not the forged report.
            expect(res.body.projector).toMatchObject({ mode: 'slide', page: 1, v: 3 });
        }
        expect(redisState.current.lrange).not.toHaveBeenCalled();
        expect(redisState.current.eval).not.toHaveBeenCalled();
    });

    it('writes applied with projector report at even when an older applied row exists', async () => {
        const mem = redisState.current._mem as Map<string, string>;
        const lidA = '550e8400-e29b-41d4-a716-446655440002';
        const lidB = '550e8400-e29b-41d4-a716-446655440003';
        mem.set(`present:cmdmeta:v1:${lidA}`, JSON.stringify({ kind: 'view', at: 5000, view: 'index' }));
        mem.set('present:applied:v1', JSON.stringify({ id: lidB, kind: 'layout', at: 4990 }));

        const res = await call(projectorGet({ st: '1', mode: 'index', page: '1', v: '1', lid: lidA }));

        expect(res.body.applied).toMatchObject({ id: lidA, kind: 'view', view: 'index', at: 5000 });
    });

    it('uses the pre-rate-limit report timestamp so a stalled poll cannot supersede a newer commit', async () => {
        const mem = redisState.current._mem as Map<string, string>;
        let releaseIncr: (() => void) | null = null;
        let stallFirstIncr = true;
        redisState.current.incr = vi.fn(async () => {
            if (stallFirstIncr) {
                stallFirstIncr = false;
                await new Promise<void>(resolve => {
                    releaseIncr = resolve;
                });
            }
            return 1;
        });

        const stalled = call(projectorGet({ st: '1', mode: 'slide', page: '1', v: '1' }));
        vi.spyOn(Date, 'now').mockReturnValue(6000);
        const newer = await call(projectorGet({ st: '1', mode: 'index', page: '1', v: '2' }));
        expect(newer.body.projector).toMatchObject({ mode: 'index', v: 2, at: 6000 });

        releaseIncr?.();
        const older = await stalled;
        expect(older.body.projector).toMatchObject({ mode: 'index', v: 2, at: 6000 });
        expect(mem.get('present:pstate:v1')).toContain('"mode":"index"');
    }, 10_000);

    it('keeps first applied at when the same lid is reported again', async () => {
        const mem = redisState.current._mem as Map<string, string>;
        const lid = '550e8400-e29b-41d4-a716-446655440010';
        mem.set(`present:cmdmeta:v1:${lid}`, JSON.stringify({ kind: 'view', at: 5000, view: 'index' }));

        await call(projectorGet({ st: '1', mode: 'index', page: '1', v: '1', lid }));
        const first = JSON.parse(mem.get('present:applied:v1')!) as { at: number };

        vi.spyOn(Date, 'now').mockReturnValue(8000);
        await call(projectorGet({ st: '1', mode: 'index', page: '1', v: '2', lid }));
        const second = JSON.parse(mem.get('present:applied:v1')!) as { at: number };
        expect(second.at).toBe(first.at);
    });

    it('writes applied when projector reports a lid with cmdmeta', async () => {
        const mem = redisState.current._mem as Map<string, string>;
        const lid = '550e8400-e29b-41d4-a716-446655440000';
        mem.set(`present:cmdmeta:v1:${lid}`, JSON.stringify({ kind: 'layout', at: 5000, density: 'compact' }));

        const res = await call(projectorGet({ st: '1', mode: 'index', page: '1', v: '1', lid }));

        expect(res.statusCode).toBe(200);
        expect(res.body.applied).toMatchObject({ id: lid, kind: 'layout', density: 'compact' });
        expect(mem.get('present:applied:v1')).toContain(lid);
    });

    it('still commits projector state when stored live JSON is corrupt', async () => {
        const mem = redisState.current._mem as Map<string, string>;
        mem.set('present:pstate:v1', '{bad');
        mem.set('present:pstate:last:v1', '{bad');

        const res = await call(projectorGet({ st: '1', mode: 'pdf', page: '1', v: '0' }));

        expect(res.statusCode).toBe(200);
        expect(res.body.projector).toMatchObject({ mode: 'pdf', page: 1, v: 0, at: 5000 });
    });

    it('still commits projector state when cmdmeta is corrupt', async () => {
        const mem = redisState.current._mem as Map<string, string>;
        const lid = '550e8400-e29b-41d4-a716-446655440001';
        mem.set(`present:cmdmeta:v1:${lid}`, '{bad');
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        const res = await call(projectorGet({ st: '1', mode: 'slide', page: '2', v: '3', lid }));

        expect(res.statusCode).toBe(200);
        expect(res.body.projector).toMatchObject({ mode: 'slide', page: 2, v: 3, lid });
        expect(res.body.applied).toBeNull();
        expect(redisState.current.eval).toHaveBeenCalled();
    });

    it('rejects an older projector report without returning it as live projector', async () => {
        const mem = redisState.current._mem as Map<string, string>;
        const newer = JSON.stringify({ mode: 'index', page: 1, v: 2, at: 6000 });
        mem.set('present:pstate:v1', newer);
        mem.set('present:pstate:last:v1', newer);

        const res = await call(projectorGet({ st: '1', mode: 'pdf', page: '9', v: '0' }));

        expect(res.statusCode).toBe(200);
        expect(res.body.projector).toMatchObject({ mode: 'index', page: 1, v: 2, at: 6000 });
        expect(res.body.projectorLast?.stale).toBe(false);
    });

    it('caps the page queue by trimming the oldest backlog', async () => {
        redisState.current.rpush.mockResolvedValue(41);

        const res = await call(authPost({ action: 'page', direction: 'next' }));

        expect(res.statusCode).toBe(200);
        // Negative start keeps the newest 40 even if acks shrank the list
        // between RPUSH and LTRIM (a positive index from the stale length won't).
        expect(redisState.current.ltrim).toHaveBeenCalledWith('present:pagecmd:v1', -40, -1);

        redisState.current.ltrim.mockClear();
        redisState.current.rpush.mockResolvedValue(40);
        await call(authPost({ action: 'page', direction: 'next' }));
        expect(redisState.current.ltrim).not.toHaveBeenCalled();
    });

    it('rejects a slow send when a newer command was stored while it parsed', async () => {
        // Stored command is NEWER (issuedAt 9000) than this request's arrival
        // (Date.now mocked at 5000): the presenter already superseded it.
        redisState.current.get.mockImplementation(async (key: string) => key === 'present:cmd:v1' ? JSON.stringify({
            v: 1,
            id: 'newer',
            kind: 'clear',
            symbols: [],
            issuedAt: 9000,
        }) : null);
        redisState.current.eval.mockResolvedValue(0);

        const res = await call(authPost({ action: 'send', text: 'show hsi', lang: 'en', catalog }));

        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({ error: 'superseded' });
        expect(redisState.current.set).not.toHaveBeenCalledWith('present:cmd:v1', expect.anything(), expect.anything());
    });

    it('a later NIM-parsed send wins over an earlier one that finished parsing first', async () => {
        let now = 1000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        let resolveA!: (v: string) => void;
        let resolveB!: (v: string) => void;
        nimState.callNim
            .mockImplementationOnce(() => new Promise<string>(r => { resolveA = r; }))
            .mockImplementationOnce(() => new Promise<string>(r => { resolveB = r; }));

        const pendingA = call(authPost({ action: 'send', text: 'mystery one', lang: 'en', catalog }));
        now = 2000;
        const pendingB = call(authPost({ action: 'send', text: 'mystery two', lang: 'en', catalog }));
        await vi.waitFor(() => expect(nimState.callNim).toHaveBeenCalledTimes(2));

        now = 6000;
        resolveA(JSON.stringify({ kind: 'chart', symbols: ['^HSI'] }));
        const resA = await pendingA;
        now = 8000;
        resolveB(JSON.stringify({ kind: 'chart', symbols: ['^GSPC'] }));
        const resB = await pendingB;

        expect(resA.statusCode).toBe(200);
        expect(resB.statusCode).toBe(200);
        expect(JSON.parse(redisState.current._mem.get('present:cmd:v1')).symbols).toEqual(['^GSPC']);
    });

    it('an earlier NIM-parsed send that finishes last is still superseded', async () => {
        let now = 1000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        let resolveA!: (v: string) => void;
        nimState.callNim.mockImplementationOnce(() => new Promise<string>(r => { resolveA = r; }));

        const pendingA = call(authPost({ action: 'send', text: 'mystery one', lang: 'en', catalog }));
        await vi.waitFor(() => expect(nimState.callNim).toHaveBeenCalledTimes(1));
        now = 2000;
        const resClear = await call(authPost({ action: 'clear' }));
        now = 6000;
        resolveA(JSON.stringify({ kind: 'chart', symbols: ['^HSI'] }));
        const resA = await pendingA;

        expect(resClear.statusCode).toBe(200);
        expect(resA.statusCode).toBe(409);
        expect(JSON.parse(redisState.current._mem.get('present:cmd:v1')).kind).toBe('clear');
    });

    it('returns pageCommands [] when the queue read itself fails', async () => {
        redisState.current.get.mockResolvedValue(null);
        redisState.current.lrange.mockRejectedValue(new Error('redis down'));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        const res = await call(projectorGet({ st: '1', mode: 'pdf', page: '1', v: '0' }));

        expect(res.statusCode).toBe(200);
        expect(res.body.pageCommands).toEqual([]);
    });

    it('requires auth for page commands like every other action', async () => {
        const res = await call(makeReq({ method: 'POST', body: { action: 'page', direction: 'next' } }));
        expect(res.statusCode).toBe(401);
    });

    it('validates NIM fallback output, rejects unknown symbols/none/garbage, coerces macro charts', async () => {
        nimState.callNim.mockResolvedValueOnce(JSON.stringify({ kind: 'chart', symbols: ['^FAKE'] }));
        let res = await call(authPost({ action: 'send', text: 'mystery', lang: 'en', catalog }));
        expect(res.statusCode).toBe(422);
        expect(res.body).toEqual({ error: 'cannot_parse' });

        nimState.callNim.mockResolvedValueOnce(JSON.stringify({ kind: 'none' }));
        res = await call(authPost({ action: 'send', text: 'mystery', lang: 'en', catalog }));
        expect(res.statusCode).toBe(422);

        nimState.callNim.mockResolvedValueOnce('not json');
        res = await call(authPost({ action: 'send', text: 'mystery', lang: 'en', catalog }));
        expect(res.statusCode).toBe(422);

        // A macro "chart" is coerced to the quote it renders as, not 422ed.
        nimState.callNim.mockResolvedValueOnce(JSON.stringify({ kind: 'chart', symbols: ['US10Y'] }));
        res = await call(authPost({ action: 'send', text: 'mystery', lang: 'en', catalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command.kind).toBe('quote');
    });

    it('does not store a macro quote when a peeled highlight would be lost', async () => {
        const macroCatalog = [{ symbol: 'CPIYOY', name: 'CPI', nameEn: 'CPI', group: 'macro' }];
        nimState.callNim.mockResolvedValueOnce(JSON.stringify({ kind: 'quote', symbols: ['CPIYOY'] }));

        let res = await call(authPost({
            action: 'send',
            text: 'CPI highlight 2026-01-01 2026-02-01',
            lang: 'en',
            catalog: macroCatalog,
        }));
        expect(res.statusCode).toBe(422);
        expect(res.body).toEqual({ error: 'cannot_parse' });
        expect(redisState.current.eval).not.toHaveBeenCalled();

        res = await call(authPost({ action: 'send', text: 'CPI', lang: 'en', catalog: macroCatalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'quote', symbols: ['CPIYOY'] });
    });

    it('canonicalizes NIM compare dedupe, compare truncation, and macro quote', async () => {
        nimState.callNim.mockResolvedValueOnce(JSON.stringify({ kind: 'compare', symbols: ['^HSI', '^HSI'] }));
        let res = await call(authPost({ action: 'send', text: 'mystery', lang: 'en', catalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'chart', symbols: ['^HSI'] });

        nimState.callNim.mockResolvedValueOnce(JSON.stringify({
            kind: 'compare',
            symbols: ['^HSI', '^GSPC', '^IXIC', '^DJI', '^FTSE', '^N225'],
        }));
        res = await call(authPost({ action: 'send', text: 'mystery', lang: 'en', catalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'compare', symbols: ['^HSI', '^GSPC', '^IXIC', '^DJI', '^FTSE'] });

        nimState.callNim.mockResolvedValueOnce(JSON.stringify({ kind: 'quote', symbols: ['US10Y'] }));
        res = await call(authPost({ action: 'send', text: 'mystery', lang: 'en', catalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'quote', symbols: ['US10Y'] });
    });

    it('requires auth, valid lang, and known action/method', async () => {
        let res = await call(makeReq({ method: 'POST', body: { action: 'clear' } }));
        expect(res.statusCode).toBe(401);

        res = await call(authPost({ action: 'send', text: 'show hsi', lang: 'fr', catalog }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'Invalid lang' });

        res = await call(authPost({ action: 'missing' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'Unknown action' });

        res = await call(makeReq({ method: 'OPTIONS' }));
        expect(res.statusCode).toBe(405);
        expect(res.body).toEqual({ error: 'Method not allowed' });
    });

    it('assist requires auth, valid text length, and valid lang', async () => {
        let res = await call(makeReq({ method: 'POST', body: { action: 'assist', text: 'x'.repeat(40), lang: 'en' } }));
        expect(res.statusCode).toBe(401);

        res = await call(authPost({ action: 'assist', text: 'x'.repeat(39), lang: 'en' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_text' });

        res = await call(authPost({ action: 'assist', text: 'x'.repeat(6001), lang: 'en' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_text' });

        // Whitespace padding must not smuggle effectively-empty text past the
        // minimum: length is validated on the NORMALIZED text.
        res = await call(authPost({ action: 'assist', text: `short${' '.repeat(60)}text`, lang: 'en' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_text' });

        res = await call(authPost({ action: 'assist', text: 'x'.repeat(40), lang: 'fr' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'Invalid lang' });
    });

    it('assist returns valid cached results and skips NIM', async () => {
        const text = 'This slide explains revenue growth, margin expansion, and cost discipline for the team.';
        redisState.current.get.mockImplementation(async (key: string) => key === assistCacheKey(text, 'en')
            ? JSON.stringify({ points: ['  Say revenue improved simply. '], questions: [{ q: ' Why? ', a: ' Better margin. ' }] })
            : null);

        const res = await call(authPost({ action: 'assist', text, lang: 'en' }));

        expect(res.statusCode).toBe(200);
        expect(nimState.callNim).not.toHaveBeenCalled();
        expect(res.body.assist).toEqual({
            points: ['Say revenue improved simply.'],
            questions: [{ q: 'Why?', a: 'Better margin.' }],
        });
    });

    it('assist treats corrupt cache as miss and stores only valid canonical results', async () => {
        const text = 'This slide explains revenue growth, margin expansion, and cost discipline for the team.';
        redisState.current.get.mockImplementation(async (key: string) => key === assistCacheKey(text, 'en') ? '{bad' : null);
        nimState.callNim.mockResolvedValueOnce(JSON.stringify({
            points: ['  First  ', 'Second', 'Third', 'Fourth'],
            questions: [{ q: ' Q ', a: ' A ' }],
            extra: true,
        }));

        const res = await call(authPost({ action: 'assist', text, lang: 'en' }));

        expect(res.statusCode).toBe(200);
        expect(res.body.assist).toEqual({
            points: ['First', 'Second', 'Third'],
            questions: [{ q: 'Q', a: 'A' }],
        });
        expect(redisState.current.set).toHaveBeenCalledWith(
            assistCacheKey(text, 'en'),
            JSON.stringify(res.body.assist),
            { ex: 2592000 },
        );
    });

    it('assist returns 422 and does not cache invalid NIM output', async () => {
        const text = 'This slide explains revenue growth, margin expansion, and cost discipline for the team.';
        redisState.current.get.mockResolvedValue(null);
        nimState.callNim.mockResolvedValueOnce(JSON.stringify({ points: [], questions: [] }));

        const res = await call(authPost({ action: 'assist', text, lang: 'en' }));

        expect(res.statusCode).toBe(422);
        expect(res.body).toEqual({ error: 'cannot_generate' });
        expect(redisState.current.set).not.toHaveBeenCalledWith(assistCacheKey(text, 'en'), expect.anything(), expect.anything());

        nimState.callNim.mockResolvedValueOnce('not json');
        const res2 = await call(authPost({ action: 'assist', text, lang: 'en' }));

        expect(res2.statusCode).toBe(422);
        expect(redisState.current.set).not.toHaveBeenCalledWith(assistCacheKey(text, 'en'), expect.anything(), expect.anything());
    });

    it('assist accepts raw 40 and 6000 char text', async () => {
        redisState.current.get.mockResolvedValue(null);
        nimState.callNim.mockResolvedValue(JSON.stringify({ points: ['point'], questions: [] }));

        let res = await call(authPost({ action: 'assist', text: 'x'.repeat(40), lang: 'en' }));
        expect(res.statusCode).toBe(200);

        res = await call(authPost({ action: 'assist', text: 'x'.repeat(6000), lang: 'en' }));
        expect(res.statusCode).toBe(200);
    });

    it('validates present assist slide ids by the strict table', () => {
        expect(validatePresentAssistSlideId('1#1')).toBe('1#1');
        expect(validatePresentAssistSlideId('1784119272589#10')).toBe('1784119272589#10');
        expect(validatePresentAssistSlideId('1#')).toBeNull();
        expect(validatePresentAssistSlideId('#1')).toBeNull();
        expect(validatePresentAssistSlideId('a#1')).toBeNull();
        expect(validatePresentAssistSlideId('1#1#1')).toBeNull();
        expect(validatePresentAssistSlideId('')).toBeNull();
        expect(validatePresentAssistSlideId('1#00000000')).toBeNull();
    });

    it('validates present assist deck keys by the strict table', () => {
        expect(validatePresentAssistDeckKey('')).toBeNull();
        expect(validatePresentAssistDeckKey('x')).toBe('x');
        expect(validatePresentAssistDeckKey('x'.repeat(2048))).toBe('x'.repeat(2048));
        expect(validatePresentAssistDeckKey('x'.repeat(2049))).toBeNull();
        expect(validatePresentAssistDeckKey(1)).toBeNull();
    });

    it('validates present assist image base64 by the strict table', () => {
        expect(validatePresentAssistImageBase64('A'.repeat(99))).toBeNull();
        expect(validatePresentAssistImageBase64('A'.repeat(100))).toBe('A'.repeat(100));
        expect(validatePresentAssistImageBase64('A'.repeat(3_000_000))).toBe('A'.repeat(3_000_000));
        expect(validatePresentAssistImageBase64('A'.repeat(3_000_001))).toBeNull();
        expect(validatePresentAssistImageBase64('A'.repeat(101))).toBeNull();
        expect(validatePresentAssistImageBase64(`${'A'.repeat(99)}!`)).toBeNull();
        expect(validatePresentAssistImageBase64(`${'A'.repeat(50)}=${'A'.repeat(49)}`)).toBeNull();
    });

    it('dispatches assist text and image payloads in the specified order', async () => {
        redisState.current.get.mockResolvedValue(null);
        nimState.callNim.mockResolvedValue(JSON.stringify({ points: ['text point'], questions: [] }));
        nimState.callNimHedged.mockResolvedValue(JSON.stringify({ points: ['image point'], questions: [] }));
        const imageBody = {
            action: 'assist',
            imageBase64: 'A'.repeat(100),
            slideId: '1784119272589#10',
            deckKey: '/api/pdf-proxy?key=deck-a.pdf',
            lang: 'en',
        };

        let res = await call(authPost({ action: 'assist', text: 'x'.repeat(40), lang: 'en' }));
        expect(res.statusCode).toBe(200);
        expect(nimState.callNim).toHaveBeenCalledTimes(1);

        res = await call(authPost(imageBody));
        expect(res.statusCode).toBe(200);
        expect(nimState.callNimHedged).toHaveBeenCalledTimes(1);

        res = await call(authPost({ ...imageBody, text: 'y'.repeat(40) }));
        expect(res.statusCode).toBe(200);
        expect(nimState.callNim).toHaveBeenCalledTimes(2);
        expect(nimState.callNimHedged).toHaveBeenCalledTimes(1);

        res = await call(authPost({ action: 'assist', lang: 'en' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_text' });

        res = await call(authPost({ ...imageBody, slideId: undefined }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_slide_id' });

        res = await call(authPost({ ...imageBody, deckKey: undefined }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_deck_key' });

        res = await call(authPost({ ...imageBody, lang: 'fr' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'Invalid lang' });
    });

    it('uses deck key in present assist image cache keys to prevent slide id collisions', () => {
        const slideId = '1784119272589#3';

        const deckA = presentAssistImageCacheKey('en', '/api/pdf-proxy?key=deck-a.pdf', slideId);
        const deckB = presentAssistImageCacheKey('en', '/api/pdf-proxy?key=deck-b.pdf', slideId);

        expect(deckA).toMatch(/^present:assist:v1:img:[a-f0-9]{64}$/);
        expect(deckA).not.toBe(deckB);
    });

    it('stores a structured compare with YTD and a May–August highlight', async () => {
        const res = await call(authPost({
            action: 'compare',
            symbols: ['0P00000EBQ', '^IXIC'],
            range: 'ytd',
            highlightFrom: '2026-05-01',
            highlightTo: '2026-08-31',
        }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({
            kind: 'compare',
            symbols: ['0P00000EBQ', '^IXIC'],
            range: 'YTD',
            highlightFrom: '2026-05-01',
            highlightTo: '2026-08-31',
        });
        expect(redisState.current.eval).toHaveBeenCalled();
        expect(lastStoredCommand().kind).toBe('compare');
    });

    it('rejects a compare whose symbols are not in the supplied catalog', async () => {
        const res = await call(authPost({
            action: 'compare',
            symbols: ['QQ', '^IXIC'],
            range: 'YTD',
            catalog,
        }));
        expect(res.statusCode).toBe(422);
        expect(res.body).toEqual({ error: 'invalid_symbols' });
    });

    it('rejects a reversed highlight and a bad range', async () => {
        let res = await call(authPost({
            action: 'compare',
            symbols: ['^HSI', '^IXIC'],
            highlightFrom: '2026-08-31',
            highlightTo: '2026-05-01',
        }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_highlight' });

        res = await call(authPost({
            action: 'compare',
            symbols: ['^HSI', '^IXIC'],
            range: '1D',
        }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_range' });
    });

    it('stores an image overlay and a clear that does not use slide mode', async () => {
        let res = await call(authPost({
            action: 'overlay',
            src: 'https://cdn.example/chart.png',
            caption: 'QQQ vs HSI',
        }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({
            kind: 'overlay',
            symbols: [],
            overlay: { type: 'image', src: 'https://cdn.example/chart.png', caption: 'QQQ vs HSI' },
        });

        res = await call(authPost({ action: 'overlay', clear: true }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command.overlay).toEqual({ type: 'clear' });
        expect(res.body.command.kind).toBe('overlay');

        res = await call(authPost({ action: 'overlay', src: 'javascript:alert(1)' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_overlay' });

        res = await call(makeReq({ method: 'POST', body: { action: 'overlay', src: 'https://cdn.example/a.png' } }));
        expect(res.statusCode).toBe(401);
    });

    it('stores structured index control commands', async () => {
        const mem = redisState.current._mem as Map<string, string>;
        let res = await call(authPost({ action: 'view', view: 'index' }));
        expect(res.statusCode).toBe(200);
        const viewId = res.body.command.id as string;
        expect(res.body.command).toMatchObject({ kind: 'view', view: 'index', symbols: [] });
        expect(mem.get(`present:cmdmeta:v1:${viewId}`)).toContain('view');

        res = await call(authPost({ action: 'layout', density: 'compact' }));
        expect(res.statusCode).toBe(200);
        const layoutId = res.body.command.id as string;
        expect(res.body.command).toMatchObject({ kind: 'layout', density: 'compact', symbols: [] });
        expect(mem.get(`present:cmdmeta:v1:${layoutId}`)).toContain('compact');

        res = await call(authPost({ action: 'fullscreen', mode: 'enter' }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'fullscreen', fsMode: 'enter', symbols: [] });

        res = await call(authPost({ action: 'fullscreen', mode: 'toggle' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_fullscreen' });

        res = await call(authPost({ action: 'range', range: 'YTD' }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'range', range: 'YTD', symbols: [] });

        res = await call(authPost({ action: 'category', category: 'US' }));
        expect(res.statusCode).toBe(200);
        const categoryId = res.body.command.id as string;
        expect(res.body.command).toMatchObject({ kind: 'category', category: 'US', symbols: [] });
        expect(mem.get(`present:cmdmeta:v1:${categoryId}`)).toContain('US');

        res = await call(authPost({ action: 'category', category: 'NASDAQ' }));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_category' });

        res = await call(authPost({ action: 'highlight', symbol: '^HSI', catalog }));
        expect(res.statusCode).toBe(200);
        expect(res.body.command).toMatchObject({ kind: 'highlight', symbols: ['^HSI'] });
    });
});
