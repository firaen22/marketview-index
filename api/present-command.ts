import type { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'crypto';
import { redis } from '../lib/redis.js';
import { incrementRateLimit } from '../lib/rateLimit.js';
import { callNim, callNimHedged, getNimApiKeys, NIM_TEXT_MODELS, NIM_VISION_MODELS } from '../lib/nim.js';
import {
    ASSIST_MAX_TEXT_LEN,
    ASSIST_MIN_TEXT_LEN,
    assistCacheKey,
    buildAssistPrompt,
    buildAssistVisionPrompt,
    normalizeAssistText,
    validateAssistResult,
    type AssistResult,
} from '../lib/presentAssist.js';
import {
    buildParsePrompt,
    buildPresentCommand,
    buildStructuredCompareCommand,
    containsPeeledHighlightWindow,
    type CatalogItem,
    isExecutablePresentCommand,
    PAGE_COMMAND_FRESH_MS,
    parseCommandDeterministic,
    PRESENT_RANGES,
    type PresentCommand,
    readHighlightWindow,
    validatePresentIntent,
} from '../lib/presentCommand.js';
import {
    parseProjectorDisplayFromQuery,
    type ControlSurfaceState,
    type ProjectorDisplay,
    validateProjectorDisplay,
} from '../lib/presentDisplay.js';
import { isOverlayCaption, isOverlayImageSrc } from '../lib/presentOverlay.js';
import { isPresentFullscreenMode, isPresentIndexDensity } from '../lib/presentIndexView.js';
import { parsePresentIndexCategory } from '../lib/presentIndexCategory.js';
import {
    APPLIED_STATE_KEY,
    buildAppliedFromMeta,
    buildCmdMeta,
    cmdMetaKey,
    COMMAND_STORE_WITH_META,
    CMD_META_TTL_SECONDS,
    commitProjectorReport,
    enrichProjectorLast,
    isLiveProjector,
    PROJECTOR_LAST_KEY,
    type AppliedState,
} from '../lib/presentRemoteRedis.js';

const COMMAND_KEY = 'present:cmd:v1';
// Page turns are RELATIVE commands: unlike chart/view/clear (absolute, safe to
// coalesce last-writer-wins), every tap must reach the projector or the net
// page offset is wrong. They get a queue, not the single command slot.
const PAGE_COMMANDS_KEY = 'present:pagecmd:v1';
const PAGE_COMMANDS_MAX_DRAIN = 20;
// Backlog cap (~2 drains): a stuck controller/macro must not bank hundreds of
// page turns that the projector then replays for minutes. Oldest are dropped —
// in an overflow the net offset is already wrong; bounding the damage wins.
const PAGE_COMMANDS_MAX_QUEUE = 40;
const PROJECTOR_STATE_KEY = 'present:pstate:v1';
const CONTROL_SURFACE_KEY = 'present:pcontrol:v1';
const COMMAND_TTL_SECONDS = 120;
const PROJECTOR_STATE_TTL_SECONDS = 15;
const ASSIST_TTL_SECONDS = 2_592_000;
const RATE_LIMIT_WINDOW_SECONDS = 60;
// Projector poll (~24/min) and control poll (~15/min) can share one office NAT IP.
const RATE_LIMIT_MAX = 90;
const LANGS = ['en', 'zh-TW'];
const GROUPS = ['market', 'macro'];
const PROJECTOR_MODES = ['slide', 'pdf', 'markdown', 'html', 'url', 'index', 'heatmap'] as const;
// Duplicated from api/explain-jargon.ts:70-71; keep the client stricter.
const IMAGE_BASE64_MIN_LEN = 100;
const IMAGE_BASE64_MAX_LEN = 3_000_000;
// Matches api/explain-jargon.ts:212-221: 25s once killed a measured 42.6s
// slow-but-successful vision run, so each vision attempt gets 50s.
const VISION_TIMEOUT_MS = 50_000;
// Matches api/explain-jargon.ts:223-228: healthy vision lands ~5-9s and wins
// alone; slow spells escalate after 10s into the full race.
const HEDGE_DELAY_MS = 10_000;

interface ProjectorState {
    mode: typeof PROJECTOR_MODES[number];
    page: number;
    v: number;
    at: number;
    lid?: string;
    display?: ProjectorDisplay;
}

function authorize(providedKey: unknown, requiredKey: string): boolean {
    const provided = typeof providedKey === 'string' ? providedKey : '';
    const providedHash = crypto.createHash('sha256').update(provided).digest();
    const requiredHash = crypto.createHash('sha256').update(requiredKey).digest();
    return crypto.timingSafeEqual(providedHash, requiredHash);
}

function parseBody(body: any): { ok: true; body: any } | { ok: false } {
    if (typeof body === 'string') {
        try {
            return { ok: true, body: JSON.parse(body) };
        } catch {
            return { ok: false };
        }
    }
    return { ok: true, body };
}

function json(res: any, status: number, body: any) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(status).json(body);
}

async function rateLimit(req: any): Promise<boolean> {
    if (!redis) return true;
    try {
        const count = await incrementRateLimit(redis, req, 'presentcmd_rl', RATE_LIMIT_WINDOW_SECONDS);
        return count <= RATE_LIMIT_MAX;
    } catch (error) {
        console.error('Present command rate limit error:', error);
        return true;
    }
}

function validCatalog(value: unknown): value is CatalogItem[] {
    return Array.isArray(value)
        && value.length >= 1
        && value.length <= 120
        && value.every(item => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
            const entry = item as Record<string, unknown>;
            return typeof entry.symbol === 'string'
                && entry.symbol.length > 0
                && entry.symbol.length <= 24
                && typeof entry.name === 'string'
                && entry.name.length > 0
                && entry.name.length <= 80
                && (entry.nameEn === undefined || (typeof entry.nameEn === 'string' && entry.nameEn.length <= 80))
                && typeof entry.group === 'string'
                && GROUPS.includes(entry.group);
        });
}

function canonicalCatalog(catalog: CatalogItem[]): CatalogItem[] {
    return catalog.map(item => ({
        symbol: item.symbol,
        name: item.name,
        ...(item.nameEn !== undefined ? { nameEn: item.nameEn } : {}),
        group: item.group,
    }));
}

export const COMMAND_STORE_IF_FRESH = COMMAND_STORE_WITH_META;

async function storeCommandIfFresh(command: PresentCommand, receivedAt: number): Promise<boolean> {
    const meta = buildCmdMeta(command);
    const result = await redis!.eval(
        COMMAND_STORE_WITH_META,
        [COMMAND_KEY, cmdMetaKey(command.id)],
        [
            JSON.stringify(command),
            String(receivedAt),
            String(COMMAND_TTL_SECONDS),
            JSON.stringify(meta),
            String(CMD_META_TTL_SECONDS),
        ],
    );
    return Number(result) === 1;
}

function parseAppliedState(value: unknown): AppliedState | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (typeof raw.id !== 'string' || raw.id.length < 1 || raw.id.length > 64) return null;
    if (typeof raw.kind !== 'string' || typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null;
    const applied: AppliedState = { id: raw.id, kind: raw.kind as AppliedState['kind'], at: raw.at };
    if (raw.view !== undefined) {
        if (raw.view !== 'slide' && raw.view !== 'index' && raw.view !== 'heatmap') return null;
        applied.view = raw.view;
    }
    if (raw.density !== undefined) {
        if (!isPresentIndexDensity(raw.density)) return null;
        applied.density = raw.density;
    }
    if (raw.fsMode !== undefined) {
        if (!isPresentFullscreenMode(raw.fsMode)) return null;
        applied.fsMode = raw.fsMode;
    }
    if (raw.symbol !== undefined) {
        if (typeof raw.symbol !== 'string') return null;
        applied.symbol = raw.symbol;
    }
    if (raw.range !== undefined) {
        const rangeKey = typeof raw.range === 'string' ? raw.range.toUpperCase() : null;
        if (!rangeKey || !PRESENT_RANGES.includes(rangeKey as typeof PRESENT_RANGES[number])) return null;
        applied.range = rangeKey as AppliedState['range'];
    }
    if (raw.category !== undefined) {
        const category = parsePresentIndexCategory(raw.category);
        if (!category) return null;
        applied.category = category;
    }
    return applied;
}

async function readAppliedState(): Promise<AppliedState | null> {
    try {
        const stored = await redis!.get(APPLIED_STATE_KEY);
        if (!stored) return null;
        return parseAppliedState(parseStoredJson(stored));
    } catch {
        return null;
    }
}

async function readProjectorLastState(): Promise<ProjectorState | null> {
    try {
        const stored = await redis!.get(PROJECTOR_LAST_KEY);
        return validateProjectorState(parseStoredJson(stored));
    } catch {
        return null;
    }
}

async function enqueuePageCommand(command: PresentCommand) {
    const length = await redis!.rpush(PAGE_COMMANDS_KEY, JSON.stringify(command));
    if (typeof length === 'number' && length > PAGE_COMMANDS_MAX_QUEUE) {
        // Negative start = "keep the newest N" even if the projector's ack
        // LREMs entries between the RPUSH and this LTRIM; a positive start
        // computed from the stale length would drop un-acked turns.
        await redis!.ltrim(PAGE_COMMANDS_KEY, -PAGE_COMMANDS_MAX_QUEUE, -1);
    }
    await redis!.expire(PAGE_COMMANDS_KEY, COMMAND_TTL_SECONDS);
}

// Read only by the projector's own poll (st=1). The client acknowledges a
// command after its callback succeeds, so failed delivery remains retryable.
async function acknowledgePageCommands(ids: string[]): Promise<void> {
    const items = await redis!.lrange<unknown>(PAGE_COMMANDS_KEY, 0, -1);
    for (const item of Array.isArray(items) ? items : []) {
        try {
            const parsed = parseStoredJson(item) as any;
            if (parsed && ids.includes(parsed.id)) {
                await redis!.lrem(PAGE_COMMANDS_KEY, 1, item);
            }
        } catch {
            // Ignore malformed entries; normal polling handles them safely.
        }
    }
}

async function readPageCommands(): Promise<PresentCommand[]> {
    try {
        const items = await redis!.lrange<unknown>(PAGE_COMMANDS_KEY, 0, PAGE_COMMANDS_MAX_DRAIN - 1);
        if (!items) return [];
        const list = Array.isArray(items) ? items : [items];
        const commands: PresentCommand[] = [];
        const staleCutoff = Date.now() - PAGE_COMMAND_FRESH_MS;
        for (const item of list) {
            try {
                const parsed = parseStoredJson(item);
                if (!isExecutablePresentCommand(parsed) || parsed.kind !== 'page') continue;
                // The client filters stale commands before executing, so they are
                // never acked — prune them here or they pin the lrange window and
                // starve fresh commands behind position MAX_DRAIN.
                if (parsed.issuedAt < staleCutoff) {
                    await redis!.lrem(PAGE_COMMANDS_KEY, 1, item);
                    continue;
                }
                commands.push(parsed);
            } catch {
                // A malformed entry must not drop the rest of the queue.
            }
        }
        return commands;
    } catch (error) {
        console.error('Present page command read error:', error);
        return [];
    }
}

function oneQuery(value: unknown): string | null {
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
    return null;
}

function parseStrictInteger(value: unknown, min: number, max: number): number | null {
    const text = oneQuery(value);
    if (text === null || !/^(0|[1-9]\d*)$/.test(text)) return null;
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
    return parsed;
}

function validProjectorMode(value: unknown): ProjectorState['mode'] | null {
    const text = oneQuery(value);
    return typeof text === 'string' && (PROJECTOR_MODES as readonly string[]).includes(text) ? text as ProjectorState['mode'] : null;
}

function validLastExecutedId(value: unknown): string | null {
    const text = oneQuery(value);
    return typeof text === 'string' && text.length >= 1 && text.length <= 64 && /^[A-Za-z0-9-]+$/.test(text) ? text : null;
}

function validateProjectorState(value: unknown): ProjectorState | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    const mode = typeof raw.mode === 'string' && (PROJECTOR_MODES as readonly string[]).includes(raw.mode)
        ? raw.mode as ProjectorState['mode']
        : null;
    if (!mode) return null;
    if (typeof raw.page !== 'number' || !Number.isInteger(raw.page) || raw.page < 1 || raw.page > 2000) return null;
    if (typeof raw.v !== 'number' || !Number.isSafeInteger(raw.v) || raw.v < 0) return null;
    if (typeof raw.at !== 'number' || !Number.isSafeInteger(raw.at) || raw.at < 0) return null;
    const lid = validLastExecutedId(raw.lid);
    const display = raw.display === undefined ? undefined : validateProjectorDisplay(raw.display) ?? undefined;
    return {
        mode,
        page: raw.page,
        v: raw.v,
        at: raw.at,
        ...(lid ? { lid } : {}),
        ...(display ? { display } : {}),
    };
}

function parseStoredJson(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    return JSON.parse(value);
}

function controlDisplayFromQuery(query: Record<string, unknown>, now: number): ControlSurfaceState | null {
    if (oneQuery(query.st) !== '1' || oneQuery(query.role) !== 'control') return null;
    const display = parseProjectorDisplayFromQuery(query);
    if (!display) return null;
    return { at: now, display };
}

function validateControlSurfaceState(value: unknown): ControlSurfaceState | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (typeof raw.at !== 'number' || !Number.isSafeInteger(raw.at) || raw.at < 0) return null;
    const display = validateProjectorDisplay(raw.display);
    if (!display) return null;
    return { at: raw.at, display };
}

async function readControlSurfaceState(): Promise<ControlSurfaceState | null> {
    try {
        const stored = await redis!.get(CONTROL_SURFACE_KEY);
        if (!stored) return null;
        const parsed = parseStoredJson(stored);
        return validateControlSurfaceState(parsed);
    } catch {
        return null;
    }
}

function projectorStateFromQuery(query: Record<string, unknown>, now: number): ProjectorState | null {
    if (oneQuery(query.st) !== '1') return null;
    if (oneQuery(query.role) === 'control') return null;
    const mode = validProjectorMode(query.mode);
    const page = parseStrictInteger(query.page, 1, 2000);
    const v = parseStrictInteger(query.v, 0, Number.MAX_SAFE_INTEGER);
    if (!mode || page === null || v === null) return null;
    const lid = validLastExecutedId(query.lid);
    const display = parseProjectorDisplayFromQuery(query);
    return {
        mode,
        page,
        v,
        at: now,
        ...(lid ? { lid } : {}),
        ...(display ? { display } : {}),
    };
}

async function readProjectorState(): Promise<ProjectorState | null> {
    try {
        const stored = await redis!.get(PROJECTOR_STATE_KEY);
        return validateProjectorState(parseStoredJson(stored));
    } catch {
        return null;
    }
}

async function readCommand() {
    try {
        const stored = await redis!.get(COMMAND_KEY);
        if (!stored) return null;
        const parsed = parseStoredJson(stored);
        return isExecutablePresentCommand(parsed) ? parsed : null;
    } catch (error) {
        console.error('Present command read error:', error);
        return null;
    }
}

function parseAssistPayload(value: unknown): AssistResult | null {
    try {
        return validateAssistResult(parseStoredJson(value));
    } catch {
        return null;
    }
}

export async function readAssistCache(key: string): Promise<AssistResult | null> {
    try {
        return parseAssistPayload(await redis!.get(key));
    } catch {
        return null;
    }
}

export async function writeAssistCache(key: string, assist: AssistResult): Promise<void> {
    try {
        await redis!.set(key, JSON.stringify(assist), { ex: ASSIST_TTL_SECONDS });
    } catch (error) {
        // A generated result is still good even if caching it failed.
        console.error('Present assist cache write error:', error);
    }
}

export function validatePresentAssistImageBase64(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    if (value.length < IMAGE_BASE64_MIN_LEN || value.length > IMAGE_BASE64_MAX_LEN) return null;
    if (value.length % 4 !== 0) return null;
    if (!/^[A-Za-z0-9+/=]+$/.test(value)) return null;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
    return value;
}

export function validatePresentAssistSlideId(value: unknown): string | null {
    return typeof value === 'string' && /^\d{1,15}#\d{1,5}$/.test(value) ? value : null;
}

export function validatePresentAssistDeckKey(value: unknown): string | null {
    return typeof value === 'string' && value.length >= 1 && value.length <= 2048 ? value : null;
}

export function presentAssistImageCacheKey(lang: 'en' | 'zh-TW', deckKey: string, slideId: string): string {
    return `present:assist:v1:img:${crypto.createHash('sha256').update(`${lang}\n${deckKey}\n${slideId}`).digest('hex')}`;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (!redis) {
        return json(res, 503, { error: 'Storage not configured' });
    }

    if (req.method === 'GET') {
        const reportAt = Date.now();
        if (!await rateLimit(req)) return json(res, 429, { error: 'rate_limited' });
        // A projector report MUTATES server state (state write + acknowledgements),
        // so it must carry the same soft-gate key as POST. Plain command polls
        // stay unauthenticated; an unkeyed st=1 probe degrades to a plain poll
        // instead of being able to consume page turns or forge visible state.
        const getKey = process.env.PRESENT_API_KEY;
        const projectorAuthed = !!getKey && authorize(req.headers?.['x-api-key'], getKey);
        const query = req.query as Record<string, unknown>;
        const nextControl = projectorAuthed ? controlDisplayFromQuery(query, reportAt) : null;
        const nextProjector = projectorAuthed ? projectorStateFromQuery(query, reportAt) : null;
        const ackValues = req.query?.ack;
        const ackIds = (Array.isArray(ackValues) ? ackValues : [ackValues])
            .filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id));
        if (nextProjector && ackIds.length > 0) {
            try {
                await acknowledgePageCommands(ackIds);
            } catch (error) {
                console.error('Present page command acknowledgement error:', error);
                return json(res, 503, { error: 'page_command_ack_failed' });
            }
        }
        if (nextProjector) {
            try {
                const lid = nextProjector.lid;
                let appliedPayload: { metaKey: string; appliedJson: string } | null = null;
                if (lid) {
                    try {
                        const metaRaw = await redis.get(cmdMetaKey(lid));
                        if (metaRaw) {
                            const meta = parseStoredJson(metaRaw) as ReturnType<typeof buildCmdMeta>;
                            if (meta && typeof meta === 'object' && meta.kind) {
                                appliedPayload = {
                                    metaKey: cmdMetaKey(lid),
                                    appliedJson: JSON.stringify(
                                        buildAppliedFromMeta(lid, meta, nextProjector.at),
                                    ),
                                };
                            }
                        }
                    } catch (error) {
                        console.error('Present cmdmeta/applied parse error:', error);
                    }
                }
                await commitProjectorReport(redis, JSON.stringify(nextProjector), appliedPayload);
            } catch (error) {
                console.error('Present projector state write error:', error);
            }
        }
        if (nextControl) {
            try {
                await redis.set(CONTROL_SURFACE_KEY, JSON.stringify(nextControl), { ex: PROJECTOR_STATE_TTL_SECONDS });
            } catch (error) {
                console.error('Present control surface write error:', error);
            }
        }
        const [command, projectorStored, projectorLastStored, applied, control, pageCommands] = await Promise.all([
            readCommand(),
            readProjectorState(),
            readProjectorLastState(),
            readAppliedState(),
            nextControl ? Promise.resolve(nextControl) : readControlSurfaceState(),
            nextProjector ? readPageCommands() : Promise.resolve([]),
        ]);
        const responseTime = Date.now();
        const liveFresh = isLiveProjector(projectorStored, responseTime);
        const lastSnapshot = projectorLastStored ?? projectorStored;
        const projector = liveFresh ? projectorStored : null;
        const projectorLast = enrichProjectorLast(lastSnapshot, responseTime, liveFresh);
        return json(res, 200, {
            success: true,
            command,
            serverTime: responseTime,
            projector,
            projectorLast,
            applied,
            control,
            pageCommands,
        });
    }

    if (req.method !== 'POST') {
        return json(res, 405, { error: 'Method not allowed' });
    }

    const parsed = parseBody(req.body);
    if (!parsed.ok || !parsed.body || typeof parsed.body !== 'object' || Array.isArray(parsed.body)) {
        return json(res, 400, { error: 'Invalid JSON body' });
    }

    const requiredKey = process.env.PRESENT_API_KEY;
    if (!requiredKey) {
        return json(res, 503, { error: 'Server is missing PRESENT_API_KEY configuration' });
    }
    if (!authorize(req.headers?.['x-api-key'], requiredKey)) {
        return json(res, 401, { error: 'Unauthorized' });
    }

    try {
        if (parsed.body.action === 'clear') {
            const receivedAt = Date.now();
            const command = buildPresentCommand({ kind: 'clear', symbols: [] }, crypto.randomUUID(), receivedAt);
            if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action === 'page') {
            const direction = parsed.body.direction;
            if (direction !== 'next' && direction !== 'prev') {
                return json(res, 400, { error: 'invalid_direction' });
            }
            // Built directly, not via buildPresentCommand/NLU: this is a button
            // press, not free text, so there's no intent to parse.
            const command: PresentCommand = {
                v: 1,
                id: crypto.randomUUID(),
                kind: 'page',
                symbols: [],
                direction,
                issuedAt: Date.now(),
            };
            await enqueuePageCommand(command);
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action === 'assist') {
            const rawText = typeof parsed.body.text === 'string' ? parsed.body.text : '';
            // Validate the NORMALIZED length (mirrors client eligibility):
            // whitespace padding must not smuggle effectively-empty text into
            // a NIM call, and the cache key hashes normalized text anyway.
            const normalizedText = normalizeAssistText(rawText);
            if (normalizedText.length >= ASSIST_MIN_TEXT_LEN && normalizedText.length <= ASSIST_MAX_TEXT_LEN) {
                const lang = parsed.body.lang;
                if (!LANGS.includes(lang)) {
                    return json(res, 400, { error: 'Invalid lang' });
                }
                const cacheKey = assistCacheKey(normalizedText, lang);
                const cached = await readAssistCache(cacheKey);
                if (cached) return json(res, 200, { success: true, assist: cached });

                let assist: AssistResult | null = null;
                try {
                    const nimText = await callNim(
                        getNimApiKeys(),
                        NIM_TEXT_MODELS,
                        buildAssistPrompt(normalizedText, lang),
                        900,
                        { reasoningEffort: 'low', timeoutMs: 20_000 },
                    );
                    assist = validateAssistResult(JSON.parse(nimText));
                } catch {
                    assist = null;
                }
                if (!assist) return json(res, 422, { error: 'cannot_generate' });

                await writeAssistCache(cacheKey, assist);
                return json(res, 200, { success: true, assist });
            }

            if (!('imageBase64' in parsed.body)) {
                return json(res, 400, { error: 'invalid_text' });
            }

            const lang = parsed.body.lang;
            if (!LANGS.includes(lang)) {
                return json(res, 400, { error: 'Invalid lang' });
            }
            const slideId = validatePresentAssistSlideId(parsed.body.slideId);
            if (!slideId) {
                return json(res, 400, { error: 'invalid_slide_id' });
            }
            const deckKey = validatePresentAssistDeckKey(parsed.body.deckKey);
            if (!deckKey) {
                return json(res, 400, { error: 'invalid_deck_key' });
            }
            const imageBase64 = validatePresentAssistImageBase64(parsed.body.imageBase64);
            if (!imageBase64) {
                return json(res, 400, { error: 'invalid_image' });
            }

            const cacheKey = presentAssistImageCacheKey(lang, deckKey, slideId);
            const cached = await readAssistCache(cacheKey);
            if (cached) return json(res, 200, { success: true, assist: cached });

            let assist: AssistResult | null = null;
            try {
                const nimText = await callNimHedged(
                    getNimApiKeys(),
                    NIM_VISION_MODELS,
                    buildAssistVisionPrompt(imageBase64, lang),
                    900,
                    { timeoutMs: VISION_TIMEOUT_MS, hedgeDelayMs: HEDGE_DELAY_MS },
                );
                assist = validateAssistResult(JSON.parse(nimText));
            } catch {
                assist = null;
            }
            if (!assist) return json(res, 422, { error: 'cannot_generate' });

            await writeAssistCache(cacheKey, assist);
            return json(res, 200, { success: true, assist });
        }

        if (parsed.body.action === 'compare' || parsed.body.action === 'overlay') {
            const receivedAt = Date.now();
            let command: PresentCommand | null = null;
            if (parsed.body.action === 'overlay') {
                if (parsed.body.clear === true) {
                    command = {
                        v: 1,
                        id: crypto.randomUUID(),
                        kind: 'overlay',
                        symbols: [],
                        overlay: { type: 'clear' },
                        issuedAt: Date.now(),
                    };
                } else {
                    if (!isOverlayImageSrc(parsed.body.src)) return json(res, 400, { error: 'invalid_overlay' });
                    let caption: string | undefined;
                    if (parsed.body.caption !== undefined && parsed.body.caption !== '') {
                        if (!isOverlayCaption(parsed.body.caption)) return json(res, 400, { error: 'invalid_overlay' });
                        caption = parsed.body.caption;
                    }
                    command = {
                        v: 1,
                        id: crypto.randomUUID(),
                        kind: 'overlay',
                        symbols: [],
                        overlay: { type: 'image', src: parsed.body.src, ...(caption ? { caption } : {}) },
                        issuedAt: Date.now(),
                    };
                }
            } else {
                const highlight = readHighlightWindow(parsed.body.highlightFrom, parsed.body.highlightTo);
                if (!highlight.ok) return json(res, 400, { error: 'invalid_highlight' });
                if (parsed.body.range !== undefined) {
                    const upper = typeof parsed.body.range === 'string' ? parsed.body.range.toUpperCase() : '';
                    if (!(PRESENT_RANGES as readonly string[]).includes(upper)) {
                        return json(res, 400, { error: 'invalid_range' });
                    }
                }
                if (parsed.body.catalog !== undefined) {
                    if (!validCatalog(parsed.body.catalog)) return json(res, 400, { error: 'invalid_catalog' });
                    const validation = validatePresentIntent({
                        kind: 'compare',
                        symbols: parsed.body.symbols,
                        ...(parsed.body.range !== undefined ? { range: parsed.body.range } : {}),
                        ...(highlight.highlight ?? {}),
                    }, canonicalCatalog(parsed.body.catalog));
                    if (!validation.ok || (validation.intent.kind !== 'compare' && validation.intent.kind !== 'chart')) {
                        return json(res, 422, { error: 'invalid_symbols' });
                    }
                    command = buildPresentCommand(validation.intent, crypto.randomUUID(), Date.now());
                } else {
                    command = buildStructuredCompareCommand(
                        parsed.body.symbols,
                        parsed.body.range,
                        highlight.highlight,
                        crypto.randomUUID(),
                        Date.now(),
                    );
                    if (!command) return json(res, 400, { error: 'invalid_symbols' });
                }
            }
            if (!command || !isExecutablePresentCommand(command)) {
                return json(res, 400, { error: parsed.body.action === 'overlay' ? 'invalid_overlay' : 'invalid_symbols' });
            }
            if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action === 'view') {
            const receivedAt = Date.now();
            const validation = validatePresentIntent({ kind: 'view', symbols: [], view: parsed.body.view }, []);
            if (!validation.ok || validation.intent.kind !== 'view') {
                return json(res, 400, { error: 'invalid_view' });
            }
            const command = buildPresentCommand(validation.intent, crypto.randomUUID(), receivedAt);
            if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action === 'layout') {
            const receivedAt = Date.now();
            if (!isPresentIndexDensity(parsed.body.density)) {
                return json(res, 400, { error: 'invalid_density' });
            }
            const command = buildPresentCommand(
                { kind: 'layout', symbols: [], density: parsed.body.density },
                crypto.randomUUID(),
                receivedAt,
            );
            if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action === 'fullscreen') {
            const receivedAt = Date.now();
            if (!isPresentFullscreenMode(parsed.body.mode)) {
                return json(res, 400, { error: 'invalid_fullscreen' });
            }
            const command = buildPresentCommand(
                { kind: 'fullscreen', symbols: [], fsMode: parsed.body.mode },
                crypto.randomUUID(),
                receivedAt,
            );
            if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action === 'range') {
            const receivedAt = Date.now();
            const validation = validatePresentIntent({ kind: 'range', symbols: [], range: parsed.body.range }, []);
            if (!validation.ok || validation.intent.kind !== 'range') {
                return json(res, 400, { error: 'invalid_range' });
            }
            const command = buildPresentCommand(validation.intent, crypto.randomUUID(), receivedAt);
            if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action === 'category') {
            const receivedAt = Date.now();
            const category = parsePresentIndexCategory(parsed.body.category);
            if (!category) {
                return json(res, 400, { error: 'invalid_category' });
            }
            const validation = validatePresentIntent({ kind: 'category', symbols: [], category }, []);
            if (!validation.ok || validation.intent.kind !== 'category') {
                return json(res, 400, { error: 'invalid_category' });
            }
            const command = buildPresentCommand(validation.intent, crypto.randomUUID(), receivedAt);
            if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action === 'highlight') {
            const receivedAt = Date.now();
            const symbol = parsed.body.symbol;
            if (typeof symbol !== 'string' || symbol.length < 1 || symbol.length > 32) {
                return json(res, 400, { error: 'invalid_symbol' });
            }
            let command: PresentCommand | null = null;
            if (parsed.body.catalog !== undefined) {
                if (!validCatalog(parsed.body.catalog)) return json(res, 400, { error: 'invalid_catalog' });
                const validation = validatePresentIntent(
                    { kind: 'highlight', symbols: [symbol] },
                    canonicalCatalog(parsed.body.catalog),
                );
                if (!validation.ok || validation.intent.kind !== 'highlight') {
                    return json(res, 422, { error: 'invalid_symbols' });
                }
                command = buildPresentCommand(validation.intent, crypto.randomUUID(), receivedAt);
            } else {
                command = {
                    v: 1,
                    id: crypto.randomUUID(),
                    kind: 'highlight',
                    symbols: [symbol],
                    issuedAt: receivedAt,
                };
            }
            if (!command || !isExecutablePresentCommand(command)) {
                return json(res, 400, { error: 'invalid_symbol' });
            }
            if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
            return json(res, 200, { success: true, command });
        }

        if (parsed.body.action !== 'send') {
            return json(res, 400, { error: 'Unknown action' });
        }

        const text = typeof parsed.body.text === 'string' ? parsed.body.text.trim() : '';
        if (text.length < 1 || text.length > 200) {
            return json(res, 400, { error: 'invalid_text' });
        }
        const lang = parsed.body.lang;
        if (!LANGS.includes(lang)) {
            return json(res, 400, { error: 'Invalid lang' });
        }
        if (!validCatalog(parsed.body.catalog)) {
            return json(res, 400, { error: 'invalid_catalog' });
        }

        const catalog = canonicalCatalog(parsed.body.catalog);
        // Stamped BEFORE any NLU await: used below to detect that a newer
        // command was stored while this one was still parsing.
        const receivedAt = Date.now();
        let intent = parseCommandDeterministic(text, catalog);
        if (!intent) {
            try {
                const nimText = await callNim(
                    getNimApiKeys(),
                    NIM_TEXT_MODELS,
                    buildParsePrompt(text, catalog, lang),
                    300,
                    { reasoningEffort: 'low', timeoutMs: 12_000 },
                );
                intent = JSON.parse(nimText);
            } catch {
                return json(res, 422, { error: 'cannot_parse' });
            }
        }

        const validation = validatePresentIntent(intent, catalog);
        if (!validation.ok) {
            return json(res, 422, { error: 'cannot_parse' });
        }
        if (containsPeeledHighlightWindow(text)
            && (validation.intent.kind !== 'chart'
                && validation.intent.kind !== 'compare'
                || !validation.intent.highlightFrom
                || !validation.intent.highlightTo)) {
            return json(res, 422, { error: 'cannot_parse' });
        }

        // A parsed "next page"/"上一頁" is a RELATIVE command like the page
        // buttons: it goes to the page queue (each turn must be delivered),
        // not the last-writer-wins slot, and the supersede check below does
        // not apply — a newer absolute command doesn't invalidate a page turn.
        if (validation.intent.kind === 'page') {
            const command = buildPresentCommand(validation.intent, crypto.randomUUID(), Date.now());
            await enqueuePageCommand(command);
            return json(res, 200, { success: true, command });
        }

        // A slow NLU parse must not overwrite a command the presenter issued
        // AFTER this one (send → NIM takes seconds → presenter hits clear →
        // the old send lands last and resurrects stale intent). issuedAt is the
        // server-stamped ARRIVAL time, like every other slot writer: stamping it
        // after the NIM await made an older send that finished first look newer
        // than a later send still parsing, which was then rejected as superseded.
        const command = buildPresentCommand(validation.intent, crypto.randomUUID(), receivedAt);
        if (!await storeCommandIfFresh(command, receivedAt)) return json(res, 409, { error: 'superseded' });
        return json(res, 200, { success: true, command });
    } catch (error) {
        console.error('Present command write error:', error);
        return json(res, 500, { error: 'Failed to save command' });
    }
}
