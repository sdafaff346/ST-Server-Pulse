// Server Pulse
// Records generation outcomes (reply / no reply / how long it took) and periodic API probes,
// asks the user from time to time how the last reply was (no reply / broken / dull / good),
// and predicts how likely a good reply is now and over the next 24 hours.

const MODULE = 'server_pulse';
const STORE_KEY = 'server_pulse_data_v1';
const LOG = '[ServerPulse]';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CAP = { gens: 5000, pings: 8000, ratings: 3000, probes: 5000 };
const SKIP_TYPES = new Set(['quiet', 'impersonate']);

// Folder of this extension (e.g. "third-party/ST-Server-Pulse")
const SELF_FOLDER = (() => {
    try {
        const m = new URL(import.meta.url).pathname.match(/\/scripts\/extensions\/(.+)\/[^/]+$/);
        return m ? decodeURIComponent(m[1]) : '';
    } catch {
        return '';
    }
})();

const defaultSettings = Object.freeze({
    enabled: true,
    autoAsk: false,
    ratingIntervalMin: 45,
    ratingMinGens: 1,
    mesButton: true,
    hangSeconds: 20,
    autoBroken: true,
    pingIntervalMin: 5,
    pingSillyTavern: true,
    pingTargets: '',
    probeIntervalMin: 30,
    probeProfileId: '',
    probeUsePreset: false,
    probeSystem: '',
    probeUser: '',
    probeMaxTokens: 16,
    showBadge: true,
    badgePos: 'top-right',
    perConnection: true,
    halfLifeDays: 21,
    // 1.5.1: public status from outside (NanoGPT provider success rates, Google Cloud incidents)
    extStatus: true,
    extIntervalMin: 15,
    extUseProxy: false,
    // 1.5.1: after a NanoGPT 429, ask this SillyTavern server whether the subscription limit ran out
    nanoLimitCheck: true,
    // 1.5.2: relays (DreamLand on Cloudflare / Vercel / Supabase, cfset): check the relay's own /health with the pings
    relayHealth: true,
    // 1.6.0: borrow from similar connections, correct with how past predictions turned out, warn when first tokens slow down
    pooling: true,
    calibrate: true,
    ttftWarn: true,
    // 1.7.0: several small predictors compete; the ones that were right on this connection's own records count more
    blend: true,
});

// ---------------------------------------------------------------- settings & data

function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    if (!extensionSettings[MODULE]) {
        extensionSettings[MODULE] = structuredClone(defaultSettings);
    }
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(extensionSettings[MODULE], key)) {
            extensionSettings[MODULE][key] = defaultSettings[key];
        }
    }
    return extensionSettings[MODULE];
}

let data = emptyData();

function emptyData() {
    return { gens: [], pings: [], ratings: [], probes: [], ext: emptyExt(), relays: {}, lastPromptAt: 0, lastPingAt: 0, lastProbeAt: 0 };
}

function emptyExt() {
    return { nano: {}, google: null, lastAt: 0 };
}

/** 1.5.1 added `ext` (public status). Older stores have none; keep everything else as it is. Exported for testing. */
export function migrateData(d) {
    if (!Array.isArray(d.probes)) d.probes = [];
    if (!d.ext || typeof d.ext !== 'object') d.ext = emptyExt();
    if (!d.ext.nano || typeof d.ext.nano !== 'object') d.ext.nano = {};
    if (!Number.isFinite(d.ext.lastAt)) d.ext.lastAt = 0;
    // 1.5.2: what each relay's /health said last
    if (!d.relays || typeof d.relays !== 'object' || Array.isArray(d.relays)) d.relays = {};
    migrateRatings(d.ratings);
    repairGens(d);
    return d;
}

/**
 * 1.7.0: two kinds of records from older versions said the wrong thing (checked against SillyTavern 1.19.1).
 * 1) A slash command typed into the message box starts a "generation" that never sends anything. It was closed
 *    when the next one began and counted as an empty reply. Sign: nothing arrived, no error, and it "ended" at
 *    the very moment the next record starts.
 * 2) When the connection broke before the first letter, the "..." placeholder was taken for a real reply.
 * Nothing is deleted: 1) is marked `ghost` and skipped, 2) becomes a lost connection. Exported for testing.
 */
export function repairGens(d) {
    if (d.repaired170) return d;
    const streams = new Set(d.gens.filter(g => g.ttft != null).map(g => g.key));
    for (let i = 0; i < d.gens.length; i++) {
        const g = d.gens[i];
        const next = d.gens[i + 1];
        if (g.cls === 'empty' && !g.err && g.mesDate == null && g.ttft == null && next && Math.abs(next.t - (g.t + g.ms)) <= 60) g.ghost = true;
        else if (g.cls === 'ok' && !g.stopped && g.len === 3 && g.ttft == null && streams.has(g.key)
            && !d.ratings.some(r => r.genT === g.t)) { g.cls = 'network'; g.ok = false; }
    }
    d.repaired170 = true;
    return d;
}
let saveTimer = null;
const LOST_KEY = 'server_pulse_lost_gen';

async function loadData() {
    try {
        const stored = await SillyTavern.libs.localforage.getItem(STORE_KEY);
        if (stored && typeof stored === 'object') data = { ...data, ...stored };
        migrateData(data);
        await rekeyProbes(data);
    } catch (err) {
        console.warn(LOG, 'load failed', err);
    }
    takeLostGen();
}

/** 1.7.0: a wait that ended with a page reload is saved in localStorage (see onPageHide); pick it up here. */
function takeLostGen() {
    try {
        const rec = JSON.parse(localStorage.getItem(LOST_KEY) || 'null');
        localStorage.removeItem(LOST_KEY);
        if (!rec || !Number.isFinite(rec.t) || !rec.key || data.gens.some(g => g.t === rec.t)) return;
        data.gens.push(rec);
        data.gens.sort((a, b) => a.t - b.t);
        saveData();
    } catch { /* optional */ }
}

let cleaned = false; // 1.8.0: after "clean extension data" nothing is written again until the page reloads

function saveData() {
    clearTimeout(saveTimer);
    if (cleaned) return;
    saveTimer = setTimeout(async () => {
        for (const k of Object.keys(CAP)) {
            if (data[k].length > CAP[k]) data[k] = data[k].slice(-CAP[k]);
        }
        trimExt(data.ext, Date.now());
        try {
            await SillyTavern.libs.localforage.setItem(STORE_KEY, data);
        } catch (err) {
            console.warn(LOG, 'save failed', err);
        }
    }, 1500);
}

// ---------------------------------------------------------------- helpers

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function median(arr) {
    const a = arr.filter(x => Number.isFinite(x)).sort((x, y) => x - y);
    if (!a.length) return null;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const pct = x => `${Math.round(x * 100)}%`;

function fmtMs(ms) {
    if (!Number.isFinite(ms)) return '-';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}초` : `${Math.round(ms)}ms`;
}

/** "45분", "1시간 40분", "2일 3시간". */
export function fmtMin(min) {
    if (!Number.isFinite(min)) return '-';
    const m = Math.max(1, Math.round(min));
    if (m < 60) return `${m}분`;
    if (m < 48 * 60) return `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ''}`;
    const h = Math.round(m / 60);
    return `${Math.floor(h / 24)}일${h % 24 ? ` ${h % 24}시간` : ''}`;
}

/**
 * Connection key: source/model, plus what changes capacity on the same model:
 * Vertex AI region (global, us-central1 ...) and NanoGPT provider (each provider serves the model differently).
 * Exported for testing.
 */
export function makeConnKey({ mainApi, cc = {}, model = '', tcType = '', tcHost = '' }) {
    if (mainApi === 'openai') {
        const src = cc.chat_completion_source || 'cc';
        let suffix = '';
        if (src === 'vertexai') suffix = cc.vertexai_region || '';
        if (src === 'nanogpt') suffix = cc.nanogpt_provider || '';
        // 1.5.2: a custom endpoint is told apart by its address (a known relay by name and starting region, others by host);
        // any other source sent through a known relay (reverse proxy) gets the relay's tag
        if (src === 'custom') suffix = endpointTag(cc.custom_url);
        else if (!suffix && cc.reverse_proxy) suffix = relayOf(cc.reverse_proxy)?.tag || '';
        return `${src}/${model}${suffix ? `@${suffix}` : ''}`;
    }
    if (mainApi === 'textgenerationwebui') return `${tcType || 'tc'}/${tcHost}`;
    return String(mainApi || 'unknown');
}

function connKey() {
    const c = SillyTavern.getContext();
    try {
        let tcHost = '';
        if (c.mainApi === 'textgenerationwebui') {
            try { tcHost = new URL(c.getTextGenServer?.() || '').host; } catch { /* no server url */ }
        }
        return makeConnKey({
            mainApi: c.mainApi,
            cc: c.chatCompletionSettings || {},
            model: c.mainApi === 'openai' ? (c.getChatCompletionModel?.() || '') : '',
            tcType: c.textCompletionSettings?.type,
            tcHost,
        });
    } catch (err) {
        console.debug(LOG, 'connKey', err);
    }
    return String(c.mainApi || 'unknown');
}

/**
 * 1.8.1: the connection a profile really sends to, as a key like connKey()'s. Reads the same profile fields
 * SillyTavern 1.19.1 uses for the request (ConnectionManagerRequestService.sendRequest) plus profileOverrides().
 * null = unknown API. Exported for testing.
 */
export function profileKey(profile, api, cc = {}, proxies = []) {
    if (!profile || !api) return null;
    const url = profile['api-url'] || '';
    const model = profile.model || '';
    if (api.selected === 'openai' && api.source) {
        return makeConnKey({
            mainApi: 'openai', model,
            cc: {
                chat_completion_source: api.source,
                custom_url: url,
                vertexai_region: url || cc.vertexai_region,
                nanogpt_provider: !model || model === cc.nanogpt_model ? cc.nanogpt_provider : '',
                reverse_proxy: proxies.find(p => p.name === profile.proxy)?.url,
            },
        });
    }
    if (api.selected === 'textgenerationwebui') {
        let tcHost = '';
        try { tcHost = new URL(url).host; } catch { /* no server url */ }
        return makeConnKey({ mainApi: api.selected, tcType: api.type, tcHost });
    }
    return null;
}

/** profileKey() for saved profiles that pass `test`; null unless exactly one does. */
async function savedProfileKey(test) {
    const ctx = SillyTavern.getContext();
    const found = (ctx.extensionSettings.connectionManager?.profiles || []).filter(test);
    if (found.length !== 1) return null;
    let proxies = [];
    if (found[0].proxy) {
        try { ({ proxies } = await import('../../../openai.js')); } catch { /* proxy list not readable: no relay tag */ }
    }
    return profileKey(found[0], ctx.CONNECT_API_MAP?.[found[0].api], ctx.chatCompletionSettings, proxies);
}

/**
 * 1.8.1: older versions stored a probe made through a profile under the connection in use at that moment.
 * Moves those to the profile's own connection, once. Records whose profile is gone stay as they are.
 */
async function rekeyProbes(d) {
    if (d.rekeyed181) return;
    const keys = new Map();
    for (const p of d.probes || []) {
        if (!p?.via) continue;
        if (!keys.has(p.via)) keys.set(p.via, await savedProfileKey(x => x.name === p.via));
        p.key = keys.get(p.via) || p.key;
    }
    d.rekeyed181 = true;
}

/** The current connection's relay, if it goes through one (custom address, or another source's reverse proxy). */
function currentRelay() {
    const c = SillyTavern.getContext();
    if (c.mainApi !== 'openai') return null;
    const cc = c.chatCompletionSettings || {};
    if (cc.chat_completion_source === 'custom') return relayOf(cc.custom_url);
    return cc.reverse_proxy ? relayOf(cc.reverse_proxy) : null;
}

export function prettyKey(key) {
    const [base, suffix] = String(key).split('@');
    const [src, ...rest] = base.split('/');
    const name = { vertexai: 'Vertex AI', nanogpt: 'NanoGPT', makersuite: 'Google AI Studio', openrouter: 'OpenRouter', custom: '커스텀' }[src] || src;
    const relay = relayOfKey(key);
    if (relay) return `${name} ${rest.join('/')} · ${RELAY_KIND_LABEL[relay.kind]} ${relay.name}${relay.region ? ` · ${regionLabel(relay.kind, relay.region)}부터` : ''}`;
    const extra = suffix ? (src === 'nanogpt' ? ` · 프로바이더 ${suffix}` : ` · ${suffix}`) : (src === 'nanogpt' ? ' · 자동 라우팅' : '');
    return `${name} ${rest.join('/')}${extra}`;
}

// ---------------------------------------------------------------- relays (1.5.2)

/**
 * Relays that take an OpenAI-style request and send it on to Google from somewhere else, retrying other keys and
 * regions when Google says 429 (DreamLand relay/cloudflare, relay/vercel, relay/supabase; cfset). SillyTavern's
 * server does not pass the relay's response headers (X-Relay-Region, x-proxy-hop) to the browser, so which region
 * answered is not visible here: the key holds the relay and the region it STARTS from (a region word in the address).
 */
/** Cloudflare location hints DreamLand's worker accepts (relay/cloudflare/src/worker.js). */
export const CF_REGIONS = { enam: '미국 동부', wnam: '미국 서부', weur: '서유럽', eeur: '동유럽', sam: '남미', oc: '오세아니아', apac: '아시아', 'apac-ne': '동북아시아', 'apac-se': '동남아시아', afr: '아프리카', me: '중동' };
/** Vercel regions DreamLand's Vercel relay opens (relay/vercel/vercel.json). */
export const VERCEL_REGIONS = { iad1: '미국 동부(워싱턴)', pdx1: '미국 서부(포틀랜드)', cle1: '미국 동부(클리블랜드)', sfo1: '미국 서부(샌프란시스코)', fra1: '독일(프랑크푸르트)', lhr1: '영국(런던)' };
const SB_REGION_RE = /^[a-z]{2}-[a-z]+-\d$/;
const RELAY_KIND_LABEL = { cf: 'Cloudflare 중계', vercel: 'Vercel 중계', supabase: 'Supabase 중계' };

const safeLabel = s => String(s || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 48);

export function regionLabel(kind, region) {
    if (!region) return '';
    if (kind === 'cf') return CF_REGIONS[region] || region;
    if (kind === 'vercel') return VERCEL_REGIONS[region] || region;
    return region;
}

/**
 * A relay address -> { kind, name, region, tag, base, origin, healthUrl }, or null when it is not a known relay host.
 * Only the host and a region word at its place in the path are read. The rest of the path is never kept:
 * it can hold the relay password (https://x.workers.dev/<RELAY_KEY>/v1). Exported for testing.
 */
export function relayOf(raw) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname.toLowerCase();
    const segs = u.pathname.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s).toLowerCase(); } catch { return ''; } });
    const name = safeLabel(host.split('.')[0]);
    let kind = null;
    let region = '';
    let healthUrl = '';
    if (host.endsWith('.workers.dev')) {
        kind = 'cf';
        if (Object.hasOwn(CF_REGIONS, segs[0] || '')) region = segs[0];
        healthUrl = `${u.origin}/health`;
    } else if (host.endsWith('.vercel.app')) {
        kind = 'vercel';
        if (Object.hasOwn(VERCEL_REGIONS, segs[0] || '')) region = segs[0];
        healthUrl = `${u.origin}/health`;
    } else if (host.endsWith('.supabase.co') && segs[0] === 'functions' && segs[1] === 'v1' && safeLabel(segs[2])) {
        kind = 'supabase';
        if (SB_REGION_RE.test(segs[3] || '')) region = segs[3];
        healthUrl = `${u.origin}/functions/v1/${safeLabel(segs[2])}/health`;
    }
    if (!kind || !name) return null;
    const base = `${kind}:${name}`;
    return { kind, name, region, base, tag: region ? `${base}:${region}` : base, origin: u.origin, healthUrl };
}

/** Key suffix for a custom endpoint: a known relay, else just its host (never the path, never a password). Exported for testing. */
export function endpointTag(raw) {
    const r = relayOf(raw);
    if (r) return r.tag;
    try { return new URL(String(raw || '').trim()).host.toLowerCase(); } catch { return ''; }
}

/** "custom/gemini-4-argon@cf:dreamland-relay:weur" -> { kind, name, region, base }, or null. Exported for testing. */
export function relayOfKey(key) {
    const k = String(key);
    const at = k.lastIndexOf('@');
    if (at < 0) return null;
    const m = k.slice(at + 1).match(/^(cf|vercel|supabase):([a-z0-9_-]+)(?::([a-z0-9-]+))?$/);
    return m ? { kind: m[1], name: m[2], region: m[3] || '', base: `${m[1]}:${m[2]}` } : null;
}

/** Gemini through Vertex: directly, or through a relay (the relays above send Gemini requests to Vertex / AI Studio). */
function usesGoogle(key) {
    const k = String(key);
    return k.startsWith('vertexai/') || (!!relayOfKey(k) && /gemini/i.test(k.split('@')[0]));
}

/**
 * What a relay's /health says. DreamLand (all three hosts) answers without a password:
 * { ok, rev, key, colo, country, regions, googleKeys, studioKeys, unreadable, waitSec?, fallbackModel? }.
 * Exported for testing.
 */
export function parseRelayHealth(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    if (!('googleKeys' in json) && !('rev' in json) && !Array.isArray(json.regions)) return null;
    const n = v => (Number.isFinite(Number(v)) ? Number(v) : null);
    return {
        app: 'dreamland',
        keyOk: json.key !== false,
        googleKeys: n(json.googleKeys),
        studioKeys: n(json.studioKeys),
        regions: (Array.isArray(json.regions) ? json.regions : []).map(String).filter(r => /^[a-z0-9-]{2,20}$/.test(r)).slice(0, 20),
        unreadable: Array.isArray(json.unreadable) ? json.unreadable.length : 0,
        colo: /^[A-Za-z0-9-]{2,12}$/.test(String(json.colo || json.region || '')) ? String(json.colo || json.region) : '',
        waitSec: n(json.waitSec),
        fallback: !!json.fallbackModel,
    };
}

/**
 * How hard the relay tried before it gave up, read from its error text. Exported for testing.
 * cfset: "... (tried=direct/API_a:429,HOP_x/API_b:timeout)"; DreamLand: "60초 동안 7번 돌려 봤지만 모든 키 · 지역이 막혔어요",
 * "모든 키 · 지역이 429 예요 (Every key in every region returned 429)".
 */
export function relayTries(text) {
    const t = String(text || '');
    const m = t.match(/tried=([^\s)]+)/);
    if (m) {
        const list = m[1].split(',').filter(Boolean);
        return { tries: list.length, n429: list.filter(x => /:429$/.test(x)).length, hops: new Set(list.map(x => (x.includes('/') ? x.split('/')[0] : 'direct'))).size };
    }
    const d = t.match(/(\d+)\s*번 돌려/);
    if (d) return { rounds: Number(d[1]) };
    if (/모든 키 ?· ?지역|every key in every region/i.test(t)) return { rounds: 1 };
    return null;
}

/**
 * A relay retries quietly (other keys, other regions, then waits and tries again for up to a minute), so Google's
 * 429 often shows up only as a reply that took far longer than usual to start. Such a reply counts as a partial
 * failure. True when it started at least 2.5 times later than this connection's usual and at least 8 seconds later.
 * Exported for testing.
 */
export function maskedRetry(rec, history) {
    const useTtft = Number.isFinite(rec.ttft);
    const v = useTtft ? rec.ttft : rec.ms;
    if (!Number.isFinite(v)) return false;
    const base = history.filter(g => g !== rec && !g.stopped && !g.masked && outcomeOf(g) === 'ok'
        && (useTtft ? Number.isFinite(g.ttft) : !Number.isFinite(g.ttft) && Number.isFinite(g.ms)))
        .map(g => (useTtft ? g.ttft : g.ms));
    if (base.length < 6) return false;
    const med = median(base);
    return v >= med * 2.5 && v - med >= 8000;
}

// ---------------------------------------------------------------- outcome classification

/**
 * Sorts an error message into a failure class. Exported for testing.
 * quota    429 / RESOURCE_EXHAUSTED / rate limit: capacity ran out (Vertex dynamic shared quota, NanoGPT upstream limits)
 * overload 5xx / UNAVAILABLE / overloaded / every provider failed: the server could not serve the request
 * network  could not reach the server
 * empty    the server answered with nothing (Gemini "Candidate text empty", "no candidate" without a block reason)
 * blocked  an explicit safety block: the server worked, this content was refused
 * limit    MY key or account hit its own daily / monthly limit (NanoGPT per-key limits, Gemini per-day quota):
 *          a 429 too, but it says nothing about the server and lasts until the limit resets
 * config   key, permission, balance, bad request: a settings problem, not server health
 * other    anything else
 * NanoGPT error codes (docs.nano-gpt.com error handling) are matched as written, with "_" or spaces.
 */
export function classifyError(text) {
    const t = String(text || '');
    if (/insufficient[ _](balance|funds|credits?|quota)|not enough (balance|credits?)|payment[ _]required|\b402\b|top ?up|out of credits|balance[ _]required/i.test(t)) return 'config';
    // Relay set-up problems (DreamLand, cfset): wrong password, no Google key, a key Google does not accept
    if (RELAY_CONFIG_RE.test(t)) return 'config';
    if (LIMIT_RE.test(t)) return 'limit';
    // A relay that tried every key and region: capacity, whatever status it ends with
    if (/모든 키 ?· ?지역이 (429|막혔)|every key in every region/i.test(t)) return 'quota';
    // cfset puts Google's status first: "[upstream 403] ..." (the word "upstream" alone would read as overload)
    const up = t.match(/\[upstream (\d{3})\]/);
    if (up) {
        const code = Number(up[1]);
        if (code === 429) return 'quota';
        if (code >= 500 || code === 408) return 'overload';
        if (code >= 400) return /PROHIBITED_CONTENT|blockReason|\bSAFETY\b/.test(t) ? 'blocked' : 'config';
    }
    if (/\b429\b|RESOURCE_EXHAUSTED|resource (has been )?exhausted|too many requests|rate.?limit|quota|concurrency limit/i.test(t)) return 'quota';
    if (/PROHIBITED_CONTENT|blockReason|blocked due to|\bSAFETY\b|RECITATION|BLOCKLIST|SPII|moderation|content[ _](policy|filter)|flagged/i.test(t)) return 'blocked';
    if (/candidate text empty|returned no candidate|no message generated|empty[ _](response|reply|completion)/i.test(t)) return 'empty';
    if (/\b(500|502|503|504|520|522|524|529)\b|UNAVAILABLE|overloaded|INTERNAL|internal (server )?error|server[ _]error|DEADLINE_EXCEEDED|timed? ?out|bad gateway|service[ _]unavailable|try again later|capacity|all[ _](available[ _])?providers|no[ _](available[ _])?providers?|provider[ _](returned|error|failed|unavailable)|all[ _]fallbacks?[ _]failed|no[ _]fallbacks?[ _]available|fallbacks? failed|model[ _]not[ _]available|upstream|currently unavailable|temporarily[ _]unavailable/i.test(t)) return 'overload';
    if (/failed to fetch|relay could not reach|relay stream error|networkerror|network error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|fetch failed|could not get a reply|terminated/i.test(t)) return 'network';
    if (/\b(400|401|403|404)\b|PERMISSION_DENIED|permission[ _]denied|UNAUTHENTICATED|INVALID_ARGUMENT|NOT_FOUND|api key|service account|unauthori[sz]ed|forbidden|billing|not supported|invalid|context[ _](length|size|window)|too long|authentication[ _]error|model[ _]not[ _](found|allowed)/i.test(t)) return 'config';
    return 'other';
}

/** Relay messages that mean "fix the relay's settings" (DreamLand relay/*, cfset). */
const RELAY_CONFIG_RE = /wrong relay password|RELAY_KEY is not set|No Google key|구글 열쇠가 없|구글 인증에 실패|Durable Object 연결|no valid service account key|is not registered\. available|Only Vertex AI paths|Google token:/i;

/**
 * My own key/account limits. NanoGPT codes: daily_rpd_limit_exceeded, daily_usd_limit_exceeded,
 * api_key_rpd_limit, api_key_usd_limit, api_account_monthly_usd_limit, authentication_rate_limited.
 * Gemini/Vertex per-day quotas name the metric ("...PerDayPerProjectPerModel").
 */
const LIMIT_RE = /daily[ _](rpd|usd)[ _]limit|api[ _]key[ _](rpd|usd)[ _]limit|api[ _]account[ _]monthly[ _]usd[ _]limit|authentication[ _]rate[ _]limited|PerDay|per[ _-]day (request|token)?s? ?(limit|quota)|requests? per day|\b(daily|monthly|weekly) (request |usd |spend(ing)? |token |usage )?(limit|quota|cap)\b|(spend(ing)?|budget) limit|(limit|quota) (reached|exceeded) for (this|your) (api )?key|subscription (limit|quota|usage limit)/i;

/** Seconds the server asked us to wait ("Retry-After: 30", "retry after 30 seconds", Gemini "Please retry in 23.5s"). Exported for testing. */
export function retryAfterSec(text) {
    const m = String(text || '').match(/retry[- _]?(?:after|in)\b[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?\b/i);
    if (!m) return null;
    const n = Number(m[1]);
    const unit = (m[2] || 's').toLowerCase();
    const sec = unit.startsWith('ms') || unit.startsWith('milli') ? n / 1000 : unit.startsWith('m') ? n * 60 : n;
    return Number.isFinite(sec) && sec > 0 && sec < 7 * 24 * 3600 ? Math.round(sec) : null;
}

export const CLASS_LABEL = {
    ok: '성공', quota: '429 할당량 부족', overload: '서버 과부하(5xx)', network: '연결 끊김',
    blocked: '안전 필터 차단', config: '설정 오류', limit: '내 키 한도 초과', empty: '빈 답장', hang: '무한 대기', other: '기타 오류',
    cut: '답장이 중간에 끊김',
    masked: '중계가 재시도해 늦게 옴',
};

/**
 * How much an outcome means "no reply came". null = says nothing about the server.
 * Empty replies and endless waits count: from the user's side no reply arrived (Vertex and NanoGPT do this a lot under load).
 * An explicit safety block depends on the content far more than on the time, so it counts only a little.
 * My own key's limit is not the server's health: left out, shown separately.
 */
const FAIL_WEIGHT = { ok: 0, blocked: 0.2, quota: 1, overload: 1, network: 1, hang: 1, cut: 0.7, empty: 0.7, other: 0.6, config: null, limit: null, masked: 0.3 };
/** A relay error that says every key and region was tried stands for many failed tries, not one. */
const RELAY_GIVEUP_WEIGHT = 1.5;

function outcomeOf(rec) {
    if (rec.cls) return rec.cls;
    return rec.ok ? 'ok' : 'other'; // records from older versions
}

/** Old records have no @region/@provider suffix; let them count for every suffix of the same model. */
export function keyMatch(recKey, key) {
    if (recKey === key) return true;
    const base = key.split('@')[0];
    return !String(recKey).includes('@') && recKey === base;
}

// ---------------------------------------------------------------- 1.6.0: similar connections (borrow strength)

/** "nanogpt/zai-org/GLM-4.6@prov" -> { src, model, suffix, route, family }. Exported for testing. */
export function connParts(key) {
    const k = String(key || '');
    const slash = k.indexOf('/');
    const src = slash > 0 ? k.slice(0, slash) : k;
    const rest = slash > 0 ? k.slice(slash + 1) : '';
    const at = rest.lastIndexOf('@');
    const model = (at >= 0 ? rest.slice(0, at) : rest).toLowerCase();
    const suffix = at >= 0 ? rest.slice(at + 1) : '';
    // a relay suffix "cf:name:region" shares its route with "cf:name"
    const route = suffix ? suffix.split(':').slice(0, 2).join(':') : '';
    const bare = model.split('/').pop();
    const family = (bare.match(/[a-z]+/) || [''])[0];
    return { src, model: bare, suffix, route, family };
}

/**
 * How much the records of connection `b` say about connection `a` (0..1; 1 = the same connection).
 * Same model through another region/provider/relay counts most, then the same relay or host with another model,
 * then the same model family, then the same source.
 */
export function connSimilarity(a, b) {
    if (keyMatch(b, a) || keyMatch(a, b)) return 1;
    const x = connParts(a);
    const y = connParts(b);
    let s = 0.03;
    if (x.src === y.src) s = 0.12;
    if (x.family && x.family === y.family) s = Math.max(s, x.src === y.src ? 0.25 : 0.15);
    if (x.route && x.route === y.route && x.src === y.src) s = Math.max(s, 0.3);
    if (x.model && x.model === y.model) s = Math.max(s, 0.5);
    return s;
}

/** Below this similarity another connection is not borrowed from at all (different source and model family). */
const MIN_POOL_SIM = 0.1;

/**
 * Empirical Bayes prior for "no reply" on connection `key`, from the other connections' records
 * (Efron & Morris; beta-binomial fitted by the method of moments, which holds up best with few records).
 * Returns { p, k, n }: prior failure rate, its strength in pseudo-records, and how many other connections fed it.
 * Exported for testing.
 */
export function pooledPrior(d, key, now, halfLifeDays = 21) {
    const per = new Map();
    const add = (k, fail, t) => {
        if (fail == null || t > now || keyMatch(k, key)) return;
        const w = decay(now - t, halfLifeDays);
        if (w < 0.02) return;
        const e = per.get(k) || { w: 0, f: 0 };
        e.w += w;
        e.f += w * fail;
        per.set(k, e);
    };
    for (const g of d.gens || []) if (!g.stopped) add(g.key, FAIL_WEIGHT[g.masked && outcomeOf(g) === 'ok' ? 'masked' : outcomeOf(g)], g.t);
    for (const p of d.probes || []) add(p.key, FAIL_WEIGHT[p.cls || (p.ok ? 'ok' : 'other')], p.t);
    const NEUTRAL = { p: 0.15, k: 2, n: 0 };
    if (!per.size) return NEUTRAL;
    let used = 0;
    let sw = 0, sf = 0;
    const rates = [];
    for (const [k, e] of per) {
        const sim = connSimilarity(key, k);
        if (sim < MIN_POOL_SIM) continue; // unrelated models say nothing about this one
        const w = sim * Math.min(e.w, 40); // one busy connection must not drown the rest
        sw += w;
        sf += sim * Math.min(e.w, 40) * (e.f / e.w);
        if (e.w >= 3) rates.push({ r: e.f / e.w, n: e.w });
        used++;
    }
    if (!used) return NEUTRAL;
    // Pulled toward the neutral 15% while the similar connections have little to say
    const p = (sf + 2 * NEUTRAL.p) / (sw + 2);
    // Prior strength: how much connections differ from each other (between-connection spread)
    let k = 4;
    if (rates.length >= 3) {
        const m = rates.reduce((x, r) => x + r.r, 0) / rates.length;
        const v = rates.reduce((x, r) => x + (r.r - m) ** 2, 0) / (rates.length - 1);
        const noise = rates.reduce((x, r) => x + m * (1 - m) / r.n, 0) / rates.length;
        const tau2 = Math.max(v - noise, 1e-4);
        k = m * (1 - m) / tau2 - 1;
    }
    // Weak similarity = weak prior; never stronger than the similar records themselves
    k = clamp(Math.min(k, 2 + sw), 2, 30);
    return { p: clamp(p, 0.01, 0.95), k, n: used };
}

/**
 * 1.6.0: "did a reply arrive" events of the most similar other connections, each weighted by its similarity.
 * Used for the shape over the day (which hours go badly) and for what is happening right now on the same model.
 * Exported for testing.
 */
export function similarEvents(d, key, now, minSim = 0.15, maxKeys = 8) {
    const keys = new Set();
    for (const g of d.gens || []) if (!keyMatch(g.key, key)) keys.add(g.key);
    for (const p of d.probes || []) if (!keyMatch(p.key, key)) keys.add(p.key);
    const ranked = [...keys].map(k => ({ k, sim: connSimilarity(key, k) })).filter(x => x.sim >= minSim)
        .sort((a, b) => b.sim - a.sim).slice(0, maxKeys);
    const out = [];
    for (const { k, sim } of ranked) {
        for (const e of serverEvents(d, k, now)) {
            if (e.src === 'ext') continue;
            out.push({ ...e, bw: (e.bw ?? 1) * sim, sim, src: 'pool' });
        }
    }
    return out.sort((a, b) => a.t - b.t);
}

/** Wilson score interval (Brown, Cai & DasGupta 2001) for a rate `p` backed by `n` (effective) records. */
export function wilson(p, n, z = 1.28) {
    if (p == null || !(n > 0)) return null;
    const z2 = z * z;
    const c = (p + z2 / (2 * n)) / (1 + z2 / n);
    const h = z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / (1 + z2 / n);
    return { lo: clamp(c - h, 0, 1), hi: clamp(c + h, 0, 1) };
}

// ---------------------------------------------------------------- 1.6.0: does the prediction come true? (calibration)

const sigmoid = x => 1 / (1 + Math.exp(-x));
const logit = p => Math.log(clamp(p, 0.01, 0.99) / (1 - clamp(p, 0.01, 0.99)));

/**
 * Past "predicted chance of a reply" next to what happened, for generations that stored their prediction.
 * y = 1 for a reply, 0 for none (partial failures in between). Exported for testing.
 */
export function calibrationPairs(d, now, days = 30) {
    const out = [];
    for (const g of d.gens || []) {
        if (!Number.isFinite(g.pred) || g.stopped || g.t > now || now - g.t > days * DAY) continue;
        const cls = g.masked && outcomeOf(g) === 'ok' ? 'masked' : outcomeOf(g);
        const fail = FAIL_WEIGHT[cls];
        if (fail == null) continue;
        out.push({ p: g.pred, y: 1 - clamp(fail, 0, 1), t: g.t, key: g.key });
    }
    return out;
}

/**
 * Online Platt scaling (Platt 1999; online form: Gupta & Ramdas 2023): fits P(reply) = sigmoid(a·logit(p) + b)
 * on past predictions, with a ridge pull toward "no change" (a = 1, b = 0) so a handful of records cannot
 * bend it far. Also returns Brier scores before/after and a reliability table. Exported for testing.
 */
export function fitCalibration(pairs, { lambda = 8, minPairs = 20 } = {}) {
    const n = pairs.length;
    const brier = (f) => n ? pairs.reduce((x, q) => x + (f(q.p) - q.y) ** 2, 0) / n : null;
    const bins = [];
    for (const [lo, hi] of [[0, 0.5], [0.5, 0.7], [0.7, 0.85], [0.85, 0.95], [0.95, 1.01]]) {
        const inBin = pairs.filter(q => q.p >= lo && q.p < hi);
        if (inBin.length) bins.push({ lo, hi: Math.min(hi, 1), n: inBin.length, pred: inBin.reduce((x, q) => x + q.p, 0) / inBin.length, real: inBin.reduce((x, q) => x + q.y, 0) / inBin.length });
    }
    const raw = brier(p => p);
    if (n < minPairs) return { n, a: 1, b: 0, active: false, brierRaw: raw, brierCal: raw, bins };
    let a = 1, b = 0;
    for (let it = 0; it < 30; it++) {
        // Newton step on: sum of cross-entropy + lambda/2 · ((a-1)² + b²)
        let ga = lambda * (a - 1), gb = lambda * b, haa = lambda, hab = 0, hbb = lambda;
        for (const q of pairs) {
            const x = logit(q.p);
            const s = sigmoid(a * x + b);
            const r = s - q.y;
            const w = s * (1 - s);
            ga += r * x; gb += r;
            haa += w * x * x; hab += w * x; hbb += w;
        }
        const det = haa * hbb - hab * hab;
        if (!(Math.abs(det) > 1e-12)) break;
        const da = (hbb * ga - hab * gb) / det;
        const db = (haa * gb - hab * ga) / det;
        a -= da; b -= db;
        if (Math.abs(da) + Math.abs(db) < 1e-6) break;
    }
    a = clamp(a, 0.2, 3);
    b = clamp(b, -3, 3);
    const cal = p => sigmoid(a * logit(p) + b);
    const brierCal = brier(cal);
    // Only correct when it actually helps on these records
    const active = brierCal < raw - 1e-4;
    return { n, a, b, active, brierRaw: raw, brierCal: active ? brierCal : raw, bins };
}

export function applyCalibration(p, cal) {
    if (p == null || !cal?.active) return p;
    return sigmoid(cal.a * logit(p) + cal.b);
}

// ---------------------------------------------------------------- user ratings

/** What the user tells us about a reply. */
export const RATE = {
    noreply: { emoji: '🚫', label: '안 옴', desc: '답장이 안 오거나 끝없이 기다림' },
    broken: { emoji: '💥', label: '캐붕·고장', desc: '답장은 왔는데 망가짐 (캐붕, 깨진 글, 반복, 엉뚱한 말)' },
    dull: { emoji: '😐', label: '노잼', desc: '멀쩡하게 왔는데 재미없음' },
    soso: { emoji: '🙂', label: '그럭저럭', desc: '무난함. 아주 좋진 않지만 볼만함' },
    good: { emoji: '😊', label: '좋음', desc: '만족' },
};
const QUALITY = ['broken', 'dull', 'soso', 'good'];
// Starting guess before the user has rated anything
const QUALITY_PRIOR = { broken: 0.12, dull: 0.26, soso: 0.2, good: 0.42 };

/** Accepts the category id, its Korean label or an old 1-5 number. Exported for testing. */
export function parseRating(input) {
    const s = String(input ?? '').trim().toLowerCase().replace(/\s+/g, '');
    if (!s) return null;
    if (RATE[s]) return s;
    if (/^(안옴|무응답|노답|x|1)$/.test(s)) return 'noreply';
    if (/^(캐붕|고장|캐붕고장|캐붕·고장|망가짐|깨짐|2)$/.test(s)) return 'broken';
    if (/^(노잼|별로|재미없음|3)$/.test(s)) return 'dull';
    if (/^(그럭저럭|쏘쏘|소소|무난|무난함|보통|so-so)$/.test(s)) return 'soso';
    if (/^(좋음|굿|ok|4|5)$/.test(s)) return 'good';
    return null;
}

/** Ratings from v1.3 were 1-5 stars: 1 = did not work, 2 = bad, 3 = meh, 4-5 = good. */
export function migrateRatings(list) {
    for (const r of list || []) {
        if (r.cat) continue;
        const n = Number(r.score);
        r.cat = n <= 1 ? 'noreply' : n === 2 ? 'broken' : n === 3 ? 'dull' : 'good';
        r.migrated = true;
    }
    return list;
}

// ---------------------------------------------------------------- automatic "broken reply" hint

/**
 * Cheap signs that a reply came back broken. Only a weak hint; the user's rating always wins.
 * Exported for testing.
 */
export function detectBroken(text, typicalLen) {
    const t = String(text || '');
    const plain = t.replace(/\s+/g, ' ').trim();
    if (!plain) return null;
    if (/�{2,}/.test(t)) return '깨진 글자';
    // the same line or sentence repeated over and over
    const lines = t.split(/\n+|(?<=[.!?。！？])\s+/).map(l => l.trim()).filter(l => l.length >= 8);
    if (lines.length >= 6) {
        const counts = new Map();
        for (const l of lines) counts.set(l, (counts.get(l) || 0) + 1);
        const top = Math.max(...counts.values());
        if (top >= 3 && top / lines.length >= 0.3) return '같은 문장 반복';
    }
    // the same short chunk repeated back to back
    if (/(.{2,12}?)\1{7,}/s.test(plain)) return '같은 말 반복';
    // a Korean chat suddenly in another script
    const hangul = (plain.match(/[가-힣]/g) || []).length;
    const foreign = (plain.match(/[一-鿿぀-ヿЀ-ӿ฀-๿؀-ۿ]/g) || []).length;
    if (hangul >= 20 && foreign >= 12 && foreign / (hangul + foreign) >= 0.12) return '다른 언어 섞임';
    if (typicalLen && typicalLen >= 300 && plain.length < typicalLen * 0.12 && plain.length < 120) return '너무 짧게 끊김';
    return null;
}

// ---------------------------------------------------------------- prediction

function hourOf(t) {
    const d = new Date(t);
    return d.getHours() + d.getMinutes() / 60;
}

function isWeekend(t) {
    const day = new Date(t).getDay();
    return day === 0 || day === 6;
}

function decay(age, halfLifeDays) {
    return Math.pow(0.5, Math.max(0, age) / (halfLifeDays * DAY));
}

function hourKernel(t1, t2) {
    let dh = Math.abs(hourOf(t1) - hourOf(t2));
    dh = Math.min(dh, 24 - dh);
    return Math.exp(-(dh * dh) / (2 * 1.5 * 1.5)) * (isWeekend(t1) === isWeekend(t2) ? 1 : 0.5);
}

/** Burst weight 1/sqrt(events within +-5 minutes), so retry spam after one 429 does not dominate. */
function burstWeights(list) {
    let lo = 0;
    let hi = 0;
    for (let i = 0; i < list.length; i++) {
        while (list[lo].t < list[i].t - 5 * MIN) lo++;
        while (hi + 1 < list.length && list[hi + 1].t <= list[i].t + 5 * MIN) hi++;
        list[i].bw = 1 / Math.sqrt(hi - lo + 1);
    }
    return list;
}

/**
 * "Did a reply arrive?" events for one connection: generations, probes and the user's "no reply" ratings.
 * Exported for testing.
 */
export function serverEvents(d, key, now) {
    const raw = [];
    const failedGens = new Set();
    for (const g of d.gens) {
        if (g.stopped || g.ghost || g.t > now || !keyMatch(g.key, key)) continue;
        let cls = outcomeOf(g);
        // 1.5.2: a reply a relay got only after quietly retrying counts as a partial failure
        if (cls === 'ok' && g.masked) cls = 'masked';
        const fail = FAIL_WEIGHT[cls];
        if (fail == null) continue;
        if (fail > 0) failedGens.add(g.t);
        const ev = { t: g.t, fail, cls, src: 'gen' };
        if (g.relay && fail >= 1) ev.mult = RELAY_GIVEUP_WEIGHT;
        raw.push(ev);
    }
    for (const p of d.probes || []) {
        if (p.t > now || !keyMatch(p.key, key)) continue;
        const cls = p.cls || (p.ok ? 'ok' : 'other');
        const fail = FAIL_WEIGHT[cls];
        if (fail == null) continue;
        raw.push({ t: p.t, fail, cls, src: 'probe' });
    }
    // "No reply" from the user: counts unless the generation it refers to was already recorded as failed
    for (const r of d.ratings || []) {
        if (r.cat !== 'noreply' || r.t > now || !keyMatch(r.key, key)) continue;
        if (r.genT && failedGens.has(r.genT)) continue;
        raw.push({ t: r.t, fail: 1, cls: 'noreply', src: 'rating' });
    }
    raw.sort((x, y) => x.t - y.t);
    burstWeights(raw);
    for (const e of raw) if (e.mult) e.bw *= e.mult;
    // Public success rates of everyone using this model/provider (NanoGPT), one weak event per hour
    for (const e of extEvents(d, key, now)) raw.push(e);
    return raw.sort((x, y) => x.t - y.t);
}

// ---------------------------------------------------------------- outside status (prediction side)

/** Weight of one public hour next to one of my own generations. */
const EXT_HOUR_WEIGHT = 0.5;

/** Stored NanoGPT status for this connection (exact key; old suffix-less keys match the auto-routing entry). */
function extNanoFor(d, key) {
    const nano = d.ext?.nano || {};
    if (nano[key]) return nano[key];
    const base = String(key).split('@')[0];
    return String(key).includes('@') ? null : nano[base] || null;
}

/**
 * NanoGPT's hourly success rate (all users of this model/provider) as weak "did a reply arrive" events.
 * Exported for testing.
 */
export function extEvents(d, key, now) {
    const st = extNanoFor(d, key);
    if (!st?.hours) return [];
    const out = [];
    for (const [k, pctOk] of Object.entries(st.hours)) {
        const t = Number(k) + 30 * MIN;
        if (!Number.isFinite(t) || t > now || !Number.isFinite(pctOk)) continue;
        out.push({ t, fail: clamp(1 - pctOk / 100, 0, 1), cls: 'ext', src: 'ext', bw: EXT_HOUR_WEIGHT });
    }
    return out;
}

/** The latest public hour (if it is recent): "how is it going for everyone right now". Exported for testing. */
export function extNow(d, key, now) {
    const st = extNanoFor(d, key);
    if (!st?.hours) return null;
    let best = null;
    for (const [k, pctOk] of Object.entries(st.hours)) {
        const t = Number(k);
        if (!Number.isFinite(pctOk) || t > now || now - t > 2 * HOUR) continue;
        if (!best || t > best.t) best = { t, ok: pctOk / 100 };
    }
    return best;
}

/**
 * Google Cloud incidents that touch this Vertex connection now (product Vertex Gemini / Gemini / Vertex AI,
 * and the region in the key, if Google names locations). Exported for testing.
 */
export function incidentFor(d, key, now) {
    if (!usesGoogle(key)) return null;
    // A relay sends Gemini to Vertex (location global unless the relay sets VERTEX_LOCATION): count it as global
    const region = relayOfKey(key) ? 'global' : (String(key).split('@')[1] || '');
    const list = d.ext?.google?.incidents || [];
    let best = null;
    for (const inc of list) {
        const begin = Date.parse(inc.begin);
        const end = inc.end ? Date.parse(inc.end) : null;
        if (!Number.isFinite(begin) || begin > now || (end != null && end <= now)) continue;
        const locs = inc.locs || [];
        let w = SEVERITY_WEIGHT[inc.severity] ?? 0.3;
        if (locs.length && region) {
            const hit = locs.some(l => String(l).toLowerCase() === region.toLowerCase());
            if (!hit) {
                if (region === 'global') w *= 0.5; // global routes to many regions: partly affected
                else continue;
            }
        }
        if (!best || w > best.weight) best = { ...inc, weight: w, beginT: begin };
    }
    return best;
}

const SEVERITY_WEIGHT = { high: 0.6, medium: 0.35, low: 0.15 };

// ---------------------------------------------------------------- "are we in an outage?" (memory beyond 20 minutes)

/**
 * How long outages last, as a Weibull curve with shape < 1 (the longer one has gone on, the longer it tends to go on).
 * Big LLM services: mean time to recover 2.94 h (Chu et al., ICPE 2025: OpenAI, Anthropic, Character.AI, 537 incidents);
 * Vertex Gemini incidents on Google's status page: about 2 h to several days.
 * A 429 from shared capacity (Vertex dynamic shared quota) clears in minutes; 10 min mean as a start.
 * Once there are 3+ of my own recoveries, their median sets the scale instead.
 */
const WEIBULL_K = 0.7;
const GAMMA_1_PLUS_1_OVER_K = 1.2658; // Γ(1 + 1/0.7)
export const OUTAGE_MEAN_MIN = { quota: 10, overload: 176 };

function weibullScaleMin(cls, myMedianMin) {
    if (Number.isFinite(myMedianMin) && myMedianMin > 0) return myMedianMin / Math.pow(Math.LN2, 1 / WEIBULL_K);
    return (OUTAGE_MEAN_MIN[cls] ?? OUTAGE_MEAN_MIN.overload) / GAMMA_1_PLUS_1_OVER_K;
}

const weibullSurv = (xMin, lam) => Math.exp(-Math.pow(Math.max(0, xMin) / lam, WEIBULL_K));

/**
 * Bayesian online changepoint detection (Adams & MacKay 2007) over the "did a reply arrive" events:
 * keeps a probability for "the current stretch (regime) began k events ago", each with its own
 * beta-distributed failure rate. It works in events, not minutes, so a run of failures is not forgotten
 * when nobody sends anything for a while; the Weibull curve above then says how likely it is still going on.
 * Public hourly events are left out (they are averages, not single tries). Exported for testing.
 */
export function outageState(events, now, { recoveryMin = {} } = {}) {
    const ev = events.filter(e => e.src !== 'ext' && e.t <= now && now - e.t <= 3 * DAY);
    if (!ev.length) return null;
    const H = 1 / 40; // chance that a new stretch starts at any event
    const A0 = 1, B0 = 4; // prior failure rate of a stretch: 20%
    const pred = (f, a, b, w) => Math.pow(f * (a / (a + b)) + (1 - f) * (b / (a + b)), w);
    let runs = [{ p: 1, a: A0, b: B0, start: 0 }];
    for (let i = 0; i < ev.length; i++) {
        const f = clamp(ev[i].fail, 0, 1);
        // Retries of a failing server are evidence here, so bursts are not thinned out (unlike the hour pattern)
        const w = (ev[i].src === 'gen' ? 1 : (ev[i].bw ?? 1)) * (ev[i].src === 'gen' ? (ev[i].mult || 1) : 1);
        let cp = 0;
        const next = [];
        for (const r of runs) {
            const like = pred(f, r.a, r.b, w);
            next.push({ p: r.p * like * (1 - H), a: r.a + w * f, b: r.b + w * (1 - f), start: r.start });
            cp += r.p * H;
        }
        next.push({ p: cp * pred(f, A0, B0, w), a: A0 + w * f, b: B0 + w * (1 - f), start: i });
        const tot = next.reduce((x, r) => x + r.p, 0) || 1;
        for (const r of next) r.p /= tot;
        runs = next.filter(r => r.p > 1e-7).sort((x, y) => y.p - x.p).slice(0, 200);
    }
    const failRate = runs.reduce((x, r) => x + r.p * r.a / (r.a + r.b), 0);
    const top = runs[0];
    const regime = ev.slice(top.start);
    const fails = regime.filter(e => e.fail >= 0.6);
    const active = failRate >= 0.45 && fails.length >= 2;
    if (!active) return { active: false, failRate };
    // Failure rate inside the current stretch only (the mixture above also counts calmer, longer stretches)
    const rate = (regime.reduce((x, e) => x + clamp(e.fail, 0, 1), 0) + 0.5) / (regime.length + 1);
    const counts = {};
    for (const e of fails) counts[e.cls] = (counts[e.cls] || 0) + 1;
    const cls = (counts.quota || 0) > fails.length / 2 ? 'quota' : 'overload';
    const lam = weibullScaleMin(cls, recoveryMin[cls]);
    const start = fails[0].t;
    const lastObs = regime.at(-1).t;
    const stillAt = (t) => clamp(weibullSurv((t - start) / MIN, lam) / weibullSurv((lastObs - start) / MIN, lam), 0, 1);
    const D = Math.max(0, (now - start) / MIN);
    const moreMin = Math.pow(Math.pow(D, WEIBULL_K) + Math.pow(lam, WEIBULL_K) * Math.LN2, 1 / WEIBULL_K) - D;
    return {
        active, failRate: Math.max(failRate, rate), cls, counts, start, lastObs, failures: fails.length, n: regime.length,
        pStill: stillAt(now), stillAt, moreMin,
    };
}

/**
 * Chance that a request at time `t` gets no reply, learned from past events at similar hours.
 * Beta-smoothed toward this connection's overall failure rate. Exported for testing.
 */
export function hourlyFailure(events, t, now, halfLifeDays, prior = null, poolEv = null) {
    if (!events.length && !poolEv?.length) {
        // 1.6.0: nothing of its own yet, but similar connections know something
        if (prior?.n) return { p: clamp(prior.p * publicHourFactor(t), 0.01, 0.95), neff: 0, allW: 0, quota: 0, overload: 0, hang: 0, pooled: true };
        return { p: null, neff: 0, allW: 0, quota: 0, overload: 0, hang: 0 };
    }
    let all = 0;
    let allW = 0;
    for (const e of events) {
        const w = decay(now - e.t, halfLifeDays) * e.bw;
        all += w * e.fail;
        allW += w;
    }
    // Overall rate for this connection, pulled toward a prior while there are only a few records:
    // a neutral 15%, or (1.6.0) what similar connections show
    const pr = prior || { p: 0.15, k: 2 };
    const base = (all + pr.k * pr.p) / (allW + pr.k);
    let sw = 0, sf = 0, sq = 0, so = 0, sh = 0;
    for (const e of events) {
        const w = decay(now - e.t, halfLifeDays) * hourKernel(e.t, t) * e.bw;
        sw += w;
        sf += w * e.fail;
        if (e.cls === 'quota') sq += w;
        if (e.cls === 'masked') sq += w * 0.5; // hidden 429s behind a relay
        if (e.cls === 'overload' || e.cls === 'network' || e.cls === 'cut') so += w;
        if (e.cls === 'hang' || e.cls === 'empty' || e.cls === 'noreply') sh += w;
    }
    let k = 2; // prior strength
    let anchor = base;
    let allPool = 0;
    // 1.6.0: borrow the shape over the day from similar connections (which hours go badly for this model),
    // scaled to this connection's own level: own level, borrowed shape (shrunk toward flat when they know little)
    if (poolEv?.length) {
        let pw = 0, pf = 0, aw = 0, af = 0;
        for (const e of poolEv) {
            const w = decay(now - e.t, halfLifeDays) * e.bw;
            aw += w; af += w * e.fail;
            const wk = w * hourKernel(e.t, t);
            pw += wk; pf += wk * e.fail;
            if (e.cls === 'quota') sq += wk * 0.5;
            if (e.cls === 'overload' || e.cls === 'network' || e.cls === 'cut') so += wk * 0.5;
        }
        if (aw > 0) {
            const pAll = (af + 2 * base) / (aw + 2);
            const pHour = (pf + 2 * pAll) / (pw + 2);
            anchor = clamp(base * clamp(pHour / Math.max(pAll, 0.01), 0.3, 4), 0.01, 0.95);
            k = 2 + Math.min(pw, 10) * 0.2;
        }
        allPool = aw;
    }
    // 1.7.0: hardly any records here or nearby: start from when LLM services fail in public incident data
    if (prior) anchor = clamp(anchor * (1 + (publicHourFactor(t) - 1) * 10 / (10 + allW + allPool)), 0.01, 0.95);
    if (!events.length) return { p: anchor, neff: 0, allW: 0, quota: 0, overload: 0, hang: 0, pooled: true };
    return {
        p: (sf + k * anchor) / (sw + k),
        neff: sw,
        allW,
        quota: sw ? sq / sw : 0,
        overload: sw ? so / sw : 0,
        hang: sw ? sh / sw : 0,
    };
}

/** What is happening right now: events of the last ~20 minutes, newest weigh most. */
export function liveState(events, now, poolEv = null) {
    let sw = 0;
    let sf = 0;
    let n = 0;
    let lastFail = null;
    const recent = [];
    for (const e of events) {
        const age = now - e.t;
        if (e.src === 'ext' || age < 0 || age > 20 * MIN) continue;
        const w = Math.pow(0.5, age / (8 * MIN));
        sw += w;
        sf += w * e.fail;
        n++;
        recent.push(e);
        if (e.fail >= 1) lastFail = e;
    }
    // 1.6.0: the same model on another route failing right now says something too (half its similarity)
    let poolN = 0, poolFails = 0;
    for (const e of poolEv || []) {
        const age = now - e.t;
        if (age < 0 || age > 20 * MIN) continue;
        const w = Math.pow(0.5, age / (8 * MIN)) * (e.sim ?? 0.3) * 0.5;
        sw += w;
        sf += w * e.fail;
        poolN++;
        if (e.fail >= 0.6) poolFails++;
    }
    return { sw, sf, n, recent, lastFail, poolN, poolFails };
}

// ---------------------------------------------------------------- 1.7.0: predictors that compete

/** Gap since the last try, in minutes: right away, a little later, within the hour, some hours, a new session. */
const GAP_EDGES = [3, 15, 60, 360];
const gapBin = (ms) => { const i = GAP_EDGES.findIndex(e => ms / MIN <= e); return i < 0 ? GAP_EDGES.length : i; };
// Starting guesses: after a failure (chance to fail again), after a success (times the usual level)
const AFTER_FAIL = [0.7, 0.5, 0.35, 0.25, null];
const AFTER_OK = [0.5, 0.6, 0.8, 1, 1];

export const BLEND_LABEL = {
    base: '시간대+최근+장애 종합', hour: '비슷한 시간대', level: '요즘 평균', trend: '방금 흐름', markov: '직전 결과와 기다린 시간',
};
const BLEND_START = { base: 0.4, hour: 0.15, level: 0.15, trend: 0.15, markov: 0.15 };
const BLEND_SHARE = 0.03; // fixed share: how easily another predictor can take over after things change
const BLEND_STEPS = 150;
const blendCache = new Map();

/** What each simple predictor says about time `t`, from the events before it. `trans` = counted transitions. */
function simpleExperts(hist, t, trans) {
    let lw = 0, lf = 0, rw = 0, rf = 0;
    for (const e of hist) {
        const age = t - e.t;
        const w = decay(age, 4) * (e.bw ?? 1);
        lw += w; lf += w * e.fail;
        if (age < 6 * HOUR) { const r = Math.pow(0.5, age / (45 * MIN)); rw += r; rf += r * e.fail; }
    }
    const level = (lf + 0.3) / (lw + 2);
    const last = hist.at(-1);
    let markov = level;
    if (last) {
        const b = gapBin(t - last.t);
        const failed = last.fail >= 0.6;
        const start = failed ? Math.max(AFTER_FAIL[b] ?? level, level) : level * AFTER_OK[b];
        const c = trans[failed ? 1 : 0][b];
        markov = (c.f + 3 * start) / (c.n + 3);
    }
    return { level, trend: (rf + 1.5 * level) / (rw + 1.5), markov };
}

/**
 * Mixes several predictors by how well each did on this connection's own past records (all of them, also those
 * from before this version): every record is predicted from the ones before it, scored, and the weights follow,
 * with a small share handed around so that a predictor can come back when the server's behaviour changes
 * (fixed share, Herbster & Warmuth 1998). `markov` learns "failed N minutes ago -> fails again?" (bursty
 * failures, Gilbert-Elliott). Exported for testing.
 */
export function blendState(events, now, halfLifeDays, recoveryMin = {}) {
    const own = events.filter(e => e.src !== 'ext' && e.t <= now && now - e.t <= 60 * DAY).slice(-400);
    const n = own.length;
    let sum = 0;
    for (const e of own) sum += e.fail * (e.t % 100_003);
    const id = [n, own[0]?.t, own.at(-1)?.t, sum, halfLifeDays, recoveryMin.quota, recoveryMin.overload].join('|');
    let st = blendCache.get(id);
    if (!st) {
        const names = Object.keys(BLEND_START);
        const w = { ...BLEND_START };
        const trans = [0, 1].map(() => AFTER_OK.map(() => ({ n: 0, f: 0 })));
        const loss = Object.fromEntries([...names, 'mix'].map(k => [k, 0]));
        let scored = 0;
        // Hour and weekend of every event once: the replay compares each event with hundreds of others
        const hrs = own.map(e => hourOf(e.t));
        const wknd = own.map(e => isWeekend(e.t));
        const hourAt = (i) => {
            let all = 0, allW = 0, sf = 0, sw = 0;
            for (let j = 0; j < i; j++) {
                const w = decay(own[i].t - own[j].t, halfLifeDays) * (own[j].bw ?? 1);
                all += w * own[j].fail; allW += w;
                let dh = Math.abs(hrs[i] - hrs[j]);
                dh = Math.min(dh, 24 - dh);
                if (dh > 6) continue; // the kernel is ~0 there
                const wk = w * Math.exp(-(dh * dh) / 4.5) * (wknd[i] === wknd[j] ? 1 : 0.5);
                sf += wk * own[j].fail; sw += wk;
            }
            return (sf + 2 * (all + 0.3) / (allW + 2)) / (sw + 2);
        };
        for (let i = 1; i < n; i++) {
            const e = own[i];
            if (i >= n - BLEND_STEPS && i >= 3) {
                const hist = own.slice(0, i);
                const x = simpleExperts(hist, e.t, trans);
                x.hour = hourAt(i);
                const near = hist.slice(-40); // the last 20 minutes and the current stretch are in here
                const live = liveState(near, e.t);
                x.base = (live.sf + 1.5 * x.hour) / (live.sw + 1.5);
                const out = outageState(near, e.t, { recoveryMin });
                if (out?.active) x.base = Math.max(x.base, out.pStill * out.failRate + (1 - out.pStill) * x.base);
                const y = clamp(e.fail, 0, 1);
                let mix = 0;
                for (const k of names) mix += w[k] * x[k];
                loss.mix += (mix - y) ** 2;
                let tot = 0;
                for (const k of names) {
                    const p = clamp(x[k], 0.02, 0.98);
                    loss[k] += (x[k] - y) ** 2;
                    w[k] *= Math.pow(p, y) * Math.pow(1 - p, 1 - y);
                    tot += w[k];
                }
                for (const k of names) w[k] = (1 - BLEND_SHARE) * w[k] / tot + BLEND_SHARE * BLEND_START[k];
                scored++;
            }
            const prev = own[i - 1];
            const c = trans[prev.fail >= 0.6 ? 1 : 0][gapBin(e.t - prev.t)];
            c.n++; c.f += e.fail;
        }
        for (const k of Object.keys(loss)) loss[k] = scored ? loss[k] / scored : null;
        st = { w, trans, loss, scored };
        blendCache.set(id, st);
        if (blendCache.size > 8) blendCache.delete(blendCache.keys().next().value);
    }
    // few records: stay with the full prediction (it also knows similar connections)
    return { ...st, trust: st.scored / (st.scored + 10), now: n ? simpleExperts(own, now, st.trans) : null, last: own.at(-1) || null };
}

/** "Failed just now: try again at once or wait?" from this connection's own retries. Exported for testing. */
export function retryAdvice(blend, now) {
    const last = blend?.last;
    if (!last || last.fail < 0.6 || now - last.t > HOUR) return null;
    const c = blend.trans[1];
    const soon = c[0];
    const later = { n: c[1].n + c[2].n, f: c[1].f + c[2].f };
    if (soon.n < 5 || later.n < 5) return null;
    return { soon: 1 - soon.f / soon.n, later: 1 - later.f / later.n, nSoon: soon.n, nLater: later.n };
}

/**
 * Before a connection has records of its own: outages of big LLM services peak on US working days, 8:00-16:00
 * Pacific time, with fewer at night and on weekends (Chu et al. 2025, observation 8). The paper gives the shape;
 * the factors are deliberately small. Exported for testing.
 */
export function publicHourFactor(t) {
    const d = new Date(t - 7 * HOUR); // Pacific daylight time, as in the paper
    const day = d.getUTCDay();
    if (day === 0 || day === 6) return 0.85;
    const h = d.getUTCHours();
    return h >= 8 && h < 16 ? 1.3 : 0.9;
}

/** Typical minutes from a quota/overload failure until the next success. */
export function recoveryMinutes(events, cls) {
    const gaps = [];
    events = events.filter(e => e.src !== 'ext');
    for (let i = 0; i < events.length; i++) {
        if (events[i].cls !== cls) continue;
        if (i > 0 && events[i - 1].cls === cls && events[i].t - events[i - 1].t < 10 * MIN) continue; // count each streak once
        const next = events.slice(i + 1).find(e => e.cls === 'ok');
        if (next && next.t - events[i].t < 3 * HOUR) gaps.push((next.t - events[i].t) / MIN);
    }
    return gaps.length >= 3 ? median(gaps) : null;
}

/**
 * How slow the server is now compared with usual. Uses time to first token when streaming
 * (total time depends on how long the reply is), total time otherwise. Exported for testing.
 */
export function latencyRatio(d, key, now) {
    const ok = d.gens.filter(g => keyMatch(g.key, key) && !g.stopped && outcomeOf(g) === 'ok' && g.t <= now);
    const recentList = ok.filter(g => now - g.t <= 30 * MIN).slice(-5);
    if (!recentList.length) return { ratio: null, ms: null, kind: null };
    const useTtft = recentList.filter(g => Number.isFinite(g.ttft)).length >= recentList.length / 2;
    const val = g => useTtft ? g.ttft : g.ms;
    const med = median(recentList.map(val));
    const baseList = ok.filter(g => now - g.t <= 14 * DAY && Number.isFinite(val(g)));
    const base = median(baseList.map(val));
    const kind = useTtft ? 'ttft' : 'ms';
    const n = recentList.length;
    return baseList.length >= 6 && med && base ? { ratio: med / base, ms: med, kind, n } : { ratio: null, ms: med, kind, n };
}

/**
 * Reply-quality events (only for replies that arrived): the user's broken/dull/good ratings,
 * plus a weak "broken" hint from replies that looked broken and were not rated.
 * `anyKeyRatings`: use ratings from every connection (not enough of this connection's own yet).
 * Exported for testing.
 */
export function qualityEvents(d, key, now, { autoBroken = true, anyKeyRatings = false, pooled = false } = {}) {
    const out = [];
    const rated = new Set();
    const ownN = pooled ? (d.ratings || []).filter(r => QUALITY.includes(r.cat) && r.t <= now && keyMatch(r.key, key)).length : 0;
    for (const r of d.ratings || []) {
        if (!QUALITY.includes(r.cat) || r.t > now) continue;
        const own = keyMatch(r.key, key);
        let w = r.migrated ? 0.6 : 1;
        if (!own) {
            // 1.6.0: other connections count by how similar they are (same model elsewhere a lot, unrelated models little),
            // and less once this connection has enough ratings of its own
            if (pooled) {
                const sim = connSimilarity(key, r.key);
                if (sim < MIN_POOL_SIM) continue;
                w *= sim * (ownN >= 20 ? 0.3 : 1);
            }
            else if (!anyKeyRatings) continue;
        }
        if (w <= 0) continue;
        out.push({ t: r.t, cat: r.cat, w, src: own ? 'rating' : 'pool' });
        if (r.genT && own) rated.add(r.genT);
    }
    if (autoBroken) {
        const trust = autoBrokenTrust(d, now);
        for (const g of d.gens) {
            if (!g.sus || g.stopped || g.t > now || rated.has(g.t) || !keyMatch(g.key, key)) continue;
            const w = trust[reasonKey(g.sus)] ?? AUTO_BROKEN_WEIGHT;
            if (w > 0.01) out.push({ t: g.t, cat: 'broken', w, src: 'auto', why: g.sus });
        }
    }
    return out.sort((a, b) => a.t - b.t);
}

const AUTO_BROKEN_WEIGHT = 0.35;
const reasonKey = (why) => String(why || '').replace(/\s+/g, '');

/**
 * 1.6.0: how much each kind of "looked broken" hint deserves, learned from the replies the user rated anyway.
 * If the user keeps rating "too short" replies as good, that hint stops counting. Starts at 0.35 (no ratings),
 * goes from ~0 (always rated fine) to 0.7 (always rated broken). Exported for testing.
 */
export function autoBrokenTrust(d, now) {
    const byGen = new Map();
    for (const r of d.ratings || []) if (r.genT && QUALITY.includes(r.cat) && r.t <= now) byGen.set(r.genT, r.cat);
    const stat = {};
    for (const g of d.gens || []) {
        if (!g.sus || !byGen.has(g.t)) continue;
        const k = reasonKey(g.sus);
        const s = stat[k] || (stat[k] = { n: 0, hit: 0 });
        s.n++;
        if (byGen.get(g.t) === 'broken') s.hit++;
    }
    const out = {};
    for (const [k, s] of Object.entries(stat)) out[k] = 2 * AUTO_BROKEN_WEIGHT * (s.hit + 0.5) / (s.n + 1);
    return out;
}

/**
 * Chance of each reply quality at time `t`: kernel over similar hours, smoothed toward this
 * connection's overall mix, which is smoothed toward a neutral prior. At t = now, ratings from
 * the last hour weigh much more (the user just told us). Exported for testing.
 */
export function qualityAt(events, t, now, halfLifeDays) {
    const overall = Object.fromEntries(QUALITY.map(c => [c, 0]));
    let ow = 0;
    for (const e of events) {
        const w = decay(now - e.t, halfLifeDays) * e.w;
        overall[e.cat] += w;
        ow += w;
    }
    const k0 = 5;
    const base = {};
    for (const c of QUALITY) base[c] = (overall[c] + k0 * QUALITY_PRIOR[c]) / (ow + k0);

    const local = Object.fromEntries(QUALITY.map(c => [c, 0]));
    let lw = 0;
    const atNow = Math.abs(t - now) < MIN;
    for (const e of events) {
        let w = decay(now - e.t, halfLifeDays) * hourKernel(e.t, t) * e.w;
        if (atNow) w *= 1 + Math.pow(0.5, Math.max(0, now - e.t) / (30 * MIN));
        local[e.cat] += w;
        lw += w;
    }
    const k = 3;
    const dist = {};
    for (const c of QUALITY) dist[c] = (local[c] + k * base[c]) / (lw + k);
    return { dist, neff: lw, rated: ow > 0 };
}

/** 1-5 score: chance a reply arrives, times how good replies tend to be, minus slowness. */
export function scoreFrom(pReply, dist, latRatio) {
    const q = dist ? dist.good + 0.75 * dist.soso + 0.45 * dist.dull : 0.8;
    let sc = 1 + 4 * pReply * q;
    if (latRatio) sc -= 0.6 * clamp(Math.log2(latRatio), 0, 2);
    return clamp(sc, 1, 5);
}

export function labelFor(score) {
    if (score == null) return { text: '데이터 부족', cls: 'sp-none' };
    if (score >= 4.0) return { text: '아주 좋음', cls: 'sp-great' };
    if (score >= 3.3) return { text: '좋음', cls: 'sp-good' };
    if (score >= 2.6) return { text: '보통', cls: 'sp-mid' };
    if (score >= 1.9) return { text: '나쁨', cls: 'sp-bad' };
    return { text: '매우 나쁨', cls: 'sp-awful' };
}

/**
 * 1.6.0: why the overall verdict is what it is. The verdict mixes "a reply comes" with "the reply is good",
 * so a high reply chance can still read "bad" when replies tend to be broken; say which one it is.
 */
export function labelWhy(pReply, quality, lat) {
    if (pReply == null) return '';
    const d = quality?.dist;
    const parts = [];
    if (pReply < 0.7) parts.push('답장이 잘 안 와요');
    if (d && quality.rated && d.broken >= 0.3) parts.push('캐붕이 잦아요');
    else if (d && quality.rated && d.dull >= 0.45) parts.push('노잼이 잦아요');
    if (lat?.ratio >= 2) parts.push('느려요');
    if (!parts.length && pReply >= 0.85 && d && d.good + d.soso >= 0.6) parts.push('잘 오고 질도 괜찮아요');
    return parts.join(' · ');
}

/** The main worry about reply quality, if any. */
export function qualityMood(dist, rated) {
    if (!dist) return null;
    if (dist.broken >= 0.3) return { key: 'broken', ...RATE.broken };
    if (dist.dull >= 0.45) return { key: 'dull', ...RATE.dull };
    if (rated && dist.soso >= 0.4 && dist.soso > dist.good) return { key: 'soso', ...RATE.soso };
    if (rated && dist.good >= 0.5) return { key: 'good', ...RATE.good };
    return null;
}

/**
 * What a relay adds to the reasons: its own /health (set-up problems, how many keys and regions it rotates through)
 * and what its recent tries looked like. Reasons only: the numbers already come from the events. Exported for testing.
 */
export function relayNotes(d, key, now) {
    const relay = relayOfKey(key);
    if (!relay) return null;
    const notes = [];
    const h = d.relays?.[relay.base] || null;
    let problem = null;
    if (h && now - h.t <= 2 * HOUR) {
        const ago = fmtMin((now - h.t) / MIN);
        if (!h.ok) {
            problem = `중계 상태 확인이 안 돼요 (${ago} 전: ${h.err || '응답 없음'})`;
        } else if (h.app === 'dreamland') {
            const bad = [];
            if (!h.keyOk) bad.push('RELAY_KEY가 비어 있어요');
            if ((h.googleKeys ?? 1) + (h.studioKeys ?? 0) === 0) bad.push('구글 키(API_1 …)가 없어요');
            if (h.unreadable) bad.push(`읽지 못한 키 ${h.unreadable}개`);
            if (bad.length) problem = `중계 설정 확인 필요: ${bad.join(', ')}`;
            else {
                const start = relay.region || h.regions?.[0] || '';
                notes.push(`중계 상태: 구글 키 ${h.googleKeys ?? '-'}개${h.studioKeys ? ` + AI Studio 키 ${h.studioKeys}개` : ''}`
                    + `${h.regions?.length ? ` · 막히면 지역 ${h.regions.length}곳을 돌아요${start ? `, ${regionLabel(relay.kind, start)}부터` : ''}` : ''}`);
            }
        }
    }
    if (problem) notes.push(problem);
    const recent = d.gens.filter(g => keyMatch(g.key, key) && !g.stopped && g.t <= now && now - g.t <= HOUR);
    const masked = recent.filter(g => g.masked && outcomeOf(g) === 'ok').length;
    if (masked) notes.push(`최근 1시간 중계가 다시 시도해서 늦게 받은 답장 ${masked}번 (가려진 429로 보고 조금 반영해요)`);
    const gaveUp = recent.filter(g => g.relay && FAIL_WEIGHT[outcomeOf(g)] >= 1).at(-1);
    if (gaveUp) {
        const r = gaveUp.relay;
        const how = r.tries ? `${r.tries}번 시도${r.hops > 1 ? ` (경로 ${r.hops}곳)` : ''}` : r.rounds > 1 ? `${r.rounds}번 돌려 본` : '모든 키·지역을 시도한';
        notes.push(`${fmtMin((now - gaveUp.t) / MIN)} 전 중계가 ${how} 끝에 실패했어요`);
    }
    return { relay, health: h, problem, notes };
}

/**
 * Full prediction for connection `key` at time `now`. Exported for testing.
 */
export function predict(d, settings, key, now) {
    const hl = settings.halfLifeDays || 21;
    const ev = serverEvents(d, key, now);
    // 1.6.0: similar connections (same model elsewhere, same relay, same family) fill in while this one has few records
    const pooled = settings.pooling !== false && settings.perConnection !== false;
    const prior = pooled ? pooledPrior(d, key, now, hl) : null;
    const poolEv = pooled ? similarEvents(d, key, now) : null;
    const live = liveState(ev, now, poolEv);
    const hour = hourlyFailure(ev, now, now, hl, prior, poolEv);
    const lat = latencyRatio(d, key, now);
    // Quality: this connection's own ratings, plus similar connections' (1.6.0) or everyone's (per-connection off)
    const ownRatings = d.ratings.filter(r => QUALITY.includes(r.cat) && keyMatch(r.key, key)).length;
    const anyKeyRatings = !settings.perConnection || ownRatings < 5;
    const qev = qualityEvents(d, key, now, { autoBroken: settings.autoBroken !== false, anyKeyRatings, pooled });
    const quality = qualityAt(qev, now, now, hl);
    const reasons = [];

    // Chance of no reply now: recent events first, then how it goes for everyone right now (public status),
    // this hour's history as the prior
    const ext = extNow(d, key, now);
    let pFail = null;
    if (live.sw || ext) {
        const extW = ext ? 1 : 0;
        const prior = hour.p ?? (ext ? 1 - ext.ok : 0.1);
        pFail = (live.sf + 1.5 * prior + extW * (ext ? 1 - ext.ok : 0)) / (live.sw + 1.5 + extW);
    } else if (hour.p != null) pFail = hour.p;
    // An outage is remembered past the 20-minute window: mix in "still in the outage" by its recovery curve
    const recoveryMin = { quota: recoveryMinutes(ev, 'quota'), overload: recoveryMinutes(ev, 'overload') };
    const outage = outageState(ev, now, { recoveryMin });
    const pFailCalm = pFail;
    if (outage?.active && pFail != null) {
        pFail = Math.max(pFail, outage.pStill * outage.failRate + (1 - outage.pStill) * pFail);
    }
    // 1.7.0: let the predictors that were right on this connection's own records speak louder
    const blend = settings.blend !== false && pFail != null ? blendState(ev, now, hl, recoveryMin) : null;
    if (blend?.scored) {
        const x = { ...blend.now, hour: hour.p ?? pFail, base: pFail };
        let mix = 0;
        for (const k of Object.keys(blend.w)) mix += blend.w[k] * x[k];
        pFail = blend.trust * mix + (1 - blend.trust) * pFail;
    }
    // Google announced an incident for this product/region
    const incident = incidentFor(d, key, now);
    if (incident) pFail = 1 - (1 - (pFail ?? 0.15)) * (1 - incident.weight);
    // My own key's limit (not the server): the latest result of this connection, nothing went through since
    const lastOwn = d.gens.filter(g => keyMatch(g.key, key) && !g.stopped && !g.ghost && g.t <= now).at(-1);
    const limit = lastOwn && outcomeOf(lastOwn) === 'limit' && now - lastOwn.t < 24 * HOUR ? lastOwn : null;
    // 1.6.0: first token much slower than usual = requests are queueing at the server, which tends to come
    // before 429/5xx (time to first token = queue wait + prefill). Raise the odds of no reply a little.
    const slowWarn = settings.ttftWarn !== false && lat.kind === 'ttft' && lat.ratio >= 2 && lat.n >= 2 && !outage?.active;
    if (slowWarn && pFail != null) {
        const f = Math.min(1 + 0.5 * Math.log2(lat.ratio), 2);
        const odds = pFail / Math.max(1e-6, 1 - pFail) * f;
        pFail = odds / (1 + odds);
    }
    const pRaw = pFail == null ? null : 1 - pFail;
    // 1.6.0: correct with how past predictions turned out (only when that made them more accurate)
    const cal = settings.calibrate !== false ? fitCalibration(calibrationPairs(d, now)) : null;
    const pReply = applyCalibration(pRaw, cal);
    // How sure: records behind the number -> a range (80%)
    const nEff = clamp(live.sw + (hour.neff || 0) + Math.min(hour.allW || 0, 20) * 0.25 + (prior?.n ? prior.k : 0) + (ext ? 2 : 0), 0.5, 200);
    const range = pReply == null ? null : wilson(pReply, nEff);
    const score = pReply == null ? null : scoreFrom(pReply, quality.dist, lat.ratio);
    const pGood = pReply == null ? null : pReply * quality.dist.good;

    if (live.n) {
        const counts = {};
        for (const e of live.recent) counts[e.cls] = (counts[e.cls] || 0) + 1;
        const parts = Object.entries(counts).map(([c, n]) => `${c === 'noreply' ? '내 평가 "안 옴"' : (CLASS_LABEL[c] || c)} ${n}`);
        reasons.push(`최근 20분: ${parts.join(', ')}`);
    }
    if (live.poolFails) reasons.push(`최근 20분 같은 모델의 다른 경로(지역·중계)에서 실패 ${live.poolFails}번 · 조금 반영했어요`);
    if (lat.ms && lat.ratio) reasons.push(`${lat.kind === 'ttft' ? '첫 글자까지' : '응답'} ${fmtMs(lat.ms)} (평소의 ${lat.ratio.toFixed(1)}배)`);
    if (slowWarn) reasons.push(`첫 글자가 평소의 ${lat.ratio.toFixed(1)}배 느려요. 서버에 요청이 밀리는 중일 수 있어서 실패 가능성을 조금 올렸어요`);
    if (hour.p != null && (hour.neff >= 0.5 || hour.pooled || prior?.n)) {
        const why = hour.quota >= 0.15 ? ' · 이 시간엔 429가 잦아요' : hour.overload >= 0.15 ? ' · 이 시간엔 과부하가 잦아요' : hour.hang >= 0.15 ? ' · 이 시간엔 빈 답장·무한 대기가 잦아요' : '';
        const own = Math.round((hour.allW || 0) * 10) / 10;
        const src = hour.pooled ? `이 연결 기록이 없어 비슷한 연결 ${prior.n}곳으로 추정`
            : prior?.n && own < 15 ? `이 연결 기록 ${own}건 + 비슷한 연결 ${prior.n}곳 참고`
                : `이 시간대 기록 ${Math.round(hour.neff * 10) / 10}건 분량`;
        reasons.push(`이 시간대 평소 답장 올 확률 ${pct(1 - hour.p)} (${src})${why}`);
    }
    if (quality.rated) {
        const q = quality.dist;
        const ownQ = qev.filter(e => e.src === 'rating').length;
        const autoQ = qev.filter(e => e.src === 'auto').length;
        const poolQ = qev.filter(e => e.src === 'pool').length;
        const from = [ownQ ? `이 연결 평가 ${ownQ}개` : '', poolQ ? `비슷한 연결 평가 ${poolQ}개(비슷한 만큼만)` : '', autoQ ? `자동 감지 ${autoQ}건` : ''].filter(Boolean).join(' · ');
        reasons.push(`답장 질 예상: 좋음 ${pct(q.good)} · 그럭저럭 ${pct(q.soso)} · 노잼 ${pct(q.dull)} · 캐붕 ${pct(q.broken)}${from ? ` (${from})` : ''}${!pooled && anyKeyRatings && settings.perConnection ? ' (이 연결 평가가 적어 전체 평가 참고)' : ''}`);
    } else {
        reasons.push('답장 질은 아직 평가가 없어 기본값으로 계산 중이에요');
    }
    if (blend?.scored >= 15) {
        const top = Object.entries(blend.w).sort((a, b) => b[1] - a[1])[0];
        if (top[0] !== 'base' && top[1] >= 0.35) reasons.push(`이 연결은 지난 ${blend.scored}번 기록에서 "${BLEND_LABEL[top[0]]}" 방식이 가장 잘 맞아서 더 크게 반영했어요`);
    }
    const retry = retryAdvice(blend, now);
    if (retry) reasons.push(`실패한 뒤 3분 안에 다시 보내면 ${pct(retry.soon)}, 3분~1시간 기다리면 ${pct(retry.later)} 확률로 답장이 왔어요 (내 기록 ${retry.nSoon + retry.nLater}번)`);
    const lastAuto = qev.filter(e => e.src === 'auto' && now - e.t < HOUR).at(-1);
    if (lastAuto) reasons.push(`${Math.round((now - lastAuto.t) / MIN)}분 전 답장이 망가져 보였어요 (${lastAuto.why})`);

    if (outage?.active) {
        const ago = Math.max(1, Math.round((now - outage.start) / MIN));
        const what = outage.cls === 'quota' ? '429' : '과부하·빈 답장 같은 실패';
        reasons.push(`장애 중으로 보여요: ${fmtMin(ago)} 전부터 ${what} ${outage.failures}번 (이 구간 실패율 ${pct(outage.failRate)})`);
        reasons.push(`아직 장애가 이어질 확률 ${pct(outage.pStill)} · 이런 장애는 보통 ${fmtMin(outage.moreMin)} 정도 더 가요`);
    }
    if (ext) {
        const src = String(key).includes('@') ? '이 프로바이더' : '자동 라우팅 프로바이더들';
        reasons.push(`NanoGPT 공개 기록: 지난 1시간 ${src} 성공률 ${pct(ext.ok)} (모든 사용자 기준)`);
    }
    if (incident) {
        const since = new Date(incident.beginT).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        reasons.push(`Google이 장애를 공지했어요: ${incident.title || incident.products?.[0] || 'Vertex'} (${since}부터, 심각도 ${incident.severity || '-'})`);
    }
    const relayInfo = relayNotes(d, key, now);
    if (relayInfo) reasons.push(...relayInfo.notes);
    if (limit) {
        const ra = limit.retryAfter ? ` · 서버가 ${fmtMin(limit.retryAfter / 60)} 뒤에 다시 하라고 했어요` : '';
        reasons.push(`내 키 한도 초과로 막혀 있어요${limit.limitWhy ? ` (${limit.limitWhy})` : ''}. 서버 문제가 아니라서 예측에는 안 넣어요. 하루 한도는 보통 ${/^(vertexai|makersuite)\//.test(key) || relayOfKey(key) ? '미국 태평양 시간 자정(한국 오후 4~5시)' : 'UTC 0시(한국 오전 9시)'}에 풀려요${ra}`);
    }

    let recovery = null;
    if (!outage?.active && live.lastFail && now - live.lastFail.t < 15 * MIN && (live.lastFail.cls === 'quota' || live.lastFail.cls === 'overload')) {
        const m = recoveryMinutes(ev, live.lastFail.cls);
        recovery = { cls: live.lastFail.cls, minutes: m };
        const lastGen = d.gens.filter(g => g.t === live.lastFail.t).at(-1);
        const ra = lastGen?.retryAfter ? ` · 서버가 ${fmtMin(lastGen.retryAfter / 60)} 뒤에 다시 하라고 했어요` : '';
        reasons.push((m != null ? `${CLASS_LABEL[live.lastFail.cls]}: 보통 ${Math.max(1, Math.round(m))}분 뒤 회복돼요` : `${CLASS_LABEL[live.lastFail.cls]} 발생 중`) + ra);
    }

    if (cal?.active && pRaw != null && Math.abs(pReply - pRaw) >= 0.02) {
        reasons.push(`지난 예측 ${cal.n}번을 실제 결과와 맞춰 보니 ${pReply < pRaw ? '조금 낙관적' : '조금 비관적'}이었어요: ${pct(pRaw)} → ${pct(pReply)}로 보정했어요`);
    }
    // 1.6.0: how sure = how wide the range of the reply chance is (it was counting quality ratings before)
    const width = range ? range.hi - range.lo : 1;
    const confidence = score == null ? '없음' : width <= 0.15 ? '높음' : width <= 0.3 ? '보통' : '낮음';

    const forecast = [];
    const startHour = new Date(now);
    startHour.setMinutes(0, 0, 0);
    const incLam = weibullScaleMin('overload', recoveryMin.overload);
    for (let i = 1; i <= 24; i++) {
        const t = startHour.getTime() + i * HOUR;
        const h = hourlyFailure(ev, t, now, hl, prior, poolEv);
        const q = qualityAt(qev, t, now, hl);
        const known = h.p != null && (h.neff >= 0.3 || (poolEv?.length > 0 && (h.allW || 0) + (prior?.n || 0) > 0));
        let hp = h.p;
        // 1.7.0: if the hour of day did not help here so far, lean on the recent average instead of the hour
        if (known && blend?.scored) {
            const flat = blend.trust * (blend.w.level + blend.w.trend + blend.w.markov);
            hp = (1 - flat) * hp + flat * blend.now.level;
        }
        // An ongoing outage or incident fades out along its recovery curve over the next hours
        if (known && outage?.active) {
            const still = outage.stillAt(t);
            hp = Math.max(hp, still * outage.failRate + (1 - still) * hp);
        }
        if (known && incident) {
            const still = clamp(weibullSurv((t - incident.beginT) / MIN, incLam) / weibullSurv((now - incident.beginT) / MIN, incLam), 0, 1);
            hp = 1 - (1 - hp) * (1 - incident.weight * still);
        }
        const reply = known ? applyCalibration(1 - hp, cal) : null;
        forecast.push({
            t, reply, dist: q.dist, qneff: q.neff, neff: h.neff, quota: h.quota, overload: h.overload, hang: h.hang,
            score: known ? scoreFrom(reply, q.dist, null) : null,
            good: known ? reply * q.dist.good : null,
        });
    }

    return {
        score, pReply, pRaw, range, cal, prior, blend, retry, slowWarn, pGood, quality, mood: qualityMood(quality.dist, quality.rated),
        label: labelFor(score), labelWhy: labelWhy(pReply, quality, lat), confidence, reasons, forecast, recovery, lat,
        outage: outage?.active ? outage : null, ext, incident, limit, pFailCalm, relay: relayInfo,
        events: ev.length, qualityEvents: qev.length,
    };
}

// ---------------------------------------------------------------- generation tracking

let pending = null;
let finalizeTimer = null;

function onGenStarted(type, _params, dryRun) {
    if (dryRun || SKIP_TYPES.has(type) || !getSettings().enabled) return;
    // A previous generation that never reported its end gets closed here
    if (pending) finalize();
    pending = { t: Date.now(), t0: performance.now(), sent: !CAN_SEE_SEND, lastTok: null, key: connKey(), type, ttft: null, got: false, empty: false, text: '', mesDate: null, error: false, errText: '', apiError: false, stopped: false, stoppedAt: null };
    // 1.6.0: what we predicted right before sending (uncorrected), to check later how right it was
    // (computed right after, so sending is not held up; only records from before this generation count)
    const p = pending;
    setTimeout(() => {
        try {
            const pr = predict(data, getSettings(), p.key, p.t - 1).pRaw;
            if (pr != null) p.pred = Math.round(pr * 1000) / 1000;
        } catch { /* prediction is optional here */ }
    }, 0);
}

/** Old SillyTavern versions without this event: treat every generation as sent, as before. */
const CAN_SEE_SEND = !!globalThis.SillyTavern?.getContext?.()?.event_types?.GENERATE_AFTER_DATA;

/**
 * 1.7.0: the prompt is ready and goes out now. Before this, slash commands and set-up problems can end a
 * "generation" that never reached the server, and other extensions may spend many seconds preparing the prompt:
 * so the clock starts here, and what never got here is not recorded.
 */
function onPromptReady(_data, dryRun) {
    if (dryRun || !pending || pending.sent) return;
    pending.sent = true;
    pending.t0 = performance.now();
}

function onToken() {
    if (!pending) return;
    pending.lastTok = performance.now();
    if (pending.ttft == null) pending.ttft = pending.lastTok - pending.t0;
}

function onMessageReceived(id) {
    if (!pending) return;
    const msg = SillyTavern.getContext().chat?.[id];
    const text = String(msg?.mes ?? '');
    pending.got = true;
    pending.text = text;
    // SillyTavern shows "..." until the first letters arrive: a message that still says so is no reply
    pending.empty = !text.trim() || text.trim() === '...';
    // The stream broke off (SillyTavern only logs this, no error message): stopped, but neither finished nor by the user
    const sp = SillyTavern.getContext().streamingProcessor;
    pending.broke = !!(sp && sp.messageId === id && sp.isStopped && !sp.isFinished);
    // send_date identifies this reply (and this swipe) later, when the user rates the message
    pending.mesDate = msg?.send_date ?? null;
}

function onStopped() {
    if (pending && !pending.stopped) {
        pending.stopped = true;
        pending.stoppedAt = performance.now();
    }
}

function onGenEnded() {
    if (!pending) return;
    // Let MESSAGE_RECEIVED / error toasts land first
    clearTimeout(finalizeTimer);
    finalizeTimer = setTimeout(() => finalize(), 400);
}

/**
 * Decides what happened to a generation. Exported for testing.
 * A stop pressed after waiting a long time with nothing arriving is an endless wait (the server never answered);
 * a quick stop, or a stop while text was still coming, says nothing about the server.
 * 1.7.0: text that came and then stood still for that long before the stop = the connection died halfway
 * (SillyTavern keeps waiting then); nothing at all without an error = lost connection.
 */
export function outcomeFor(p, hangMs) {
    if (p.stopped) {
        const waited = (p.stoppedAt ?? p.end) - p.t0;
        const nothing = p.ttft == null && !(p.got && !p.empty);
        if (nothing) return waited >= hangMs ? 'hang' : 'stopped';
        const still = p.lastTok != null ? (p.stoppedAt ?? p.end) - p.lastTok : 0;
        return still >= hangMs ? 'cut' : 'stopped';
    }
    if (p.error) return p.apiError ? classifyError(p.errText) : 'config';
    if (p.broke) return p.empty ? 'network' : 'cut';
    if (!p.got) return p.ttft == null ? 'network' : 'cut';
    if (p.empty) return 'empty';
    return 'ok';
}

/**
 * 1.7.0: how long is "endless" for this connection: the setting, or twice its usual wait if that is longer
 * (thinking models can take a minute before the first letter). Exported for testing.
 */
export function hangLimitMs(gens, key, hangSeconds) {
    const own = gens.filter(g => keyMatch(g.key, key) && g.ok && !g.stopped).slice(-30);
    const usual = own.length >= 5 ? median(own.map(g => g.ttft ?? g.ms)) : null;
    return Math.max((hangSeconds || 20) * 1000, usual ? Math.min(2 * usual, 5 * MIN) : 0);
}

/** The page is closed or reloaded while waiting: people do that when a reply hangs, and the record was lost. */
function onPageHide() {
    const p = pending;
    if (!p || !p.sent || p.got || p.error) return;
    const now = performance.now();
    const cls = outcomeFor({ ...p, stopped: true, stoppedAt: now }, hangLimitMs(data.gens, p.key, getSettings().hangSeconds));
    if (cls === 'stopped') return;
    try {
        localStorage.setItem(LOST_KEY, JSON.stringify({ t: p.t, key: p.key, type: p.type, ok: false, cls, stopped: false, ms: Math.round(now - p.t0), ttft: p.ttft != null ? Math.round(p.ttft) : null, pred: p.pred }));
    } catch { /* storage full or blocked */ }
}

function finalize() {
    clearTimeout(finalizeTimer);
    const p = pending;
    if (!p) return;
    pending = null;
    // Never sent (a slash command, a set-up problem): says nothing about the server
    if (!p.sent && !p.error && !p.got) return;
    const s = getSettings();
    p.end = performance.now();
    const outcome = outcomeFor(p, hangLimitMs(data.gens, p.key, s.hangSeconds));
    const stopped = outcome === 'stopped';
    const cls = stopped ? 'ok' : outcome;
    const rec = {
        t: p.t, key: p.key, type: p.type, ok: cls === 'ok', cls, stopped,
        err: p.errText ? p.errText.slice(0, 160) : undefined,
        ms: Math.round(p.end - p.t0), ttft: p.ttft != null ? Math.round(p.ttft) : null,
    };
    if (p.mesDate != null) rec.mesDate = String(p.mesDate);
    if (Number.isFinite(p.pred)) rec.pred = p.pred;
    const ra = p.errText ? retryAfterSec(p.errText) : null;
    if (ra) rec.retryAfter = ra;
    if (cls === 'ok' && !stopped) {
        rec.len = p.text.replace(/\s+/g, ' ').trim().length;
        const typical = median(data.gens.filter(g => keyMatch(g.key, p.key) && g.len).slice(-30).map(g => g.len));
        const sus = detectBroken(p.text, typical);
        if (sus) rec.sus = sus;
        // Through a relay: a reply that started far later than usual means the relay retried behind the scenes
        if (relayOfKey(p.key) && maskedRetry(rec, data.gens.filter(g => keyMatch(g.key, p.key) && p.t - g.t <= 14 * DAY).slice(-60))) rec.masked = true;
    }
    if (p.relayTries && cls !== 'ok') rec.relay = p.relayTries;
    data.gens.push(rec);
    saveData();
    refreshBadge();
    if (cls === 'ok' && !stopped) setTimeout(maybePrompt, 1500);
    if (cls === 'quota') checkNanoLimit(rec);
}

// Error toasts during a generation count as failures (watch the toast container, do not patch toastr)
let toastObs = null;
let watchedContainer = null;
const seenToasts = new WeakSet();

function noteToast(n) {
    if (!pending || !(n instanceof HTMLElement) || seenToasts.has(n)) return;
    seenToasts.add(n);
    if (!n.classList.contains('toast-error')) return;
    const title = (n.querySelector('.toast-title')?.innerText || '').trim();
    const msg = (n.querySelector('.toast-message')?.innerText || n.innerText || '').replace(/\s+/g, ' ').trim();
    if (title === PROBE_FAIL_TITLE) return; // 1.8.0: our own "probe failed" toast is not about this generation
    pending.error = true;
    // Toasts from the API path have titles like "Chat Completion API", "API returned an error", "Text generation error".
    // Others (another extension, "Mandatory prompts exceed the context size") are local problems.
    const fromApi = !title || /API|generation|Chat Completion|Vertex|Google|NanoGPT/i.test(title) || classifyError(msg) !== 'other';
    if (fromApi) pending.apiError = true;
    if (!pending.errText) pending.errText = `${title ? `${title}: ` : ''}${msg}`.slice(0, 400);
    // A relay's "tried=..." list can sit past the cut above: read it from the whole message
    if (!pending.relayTries) pending.relayTries = relayTries(msg);
    // Close the record soon even if the end event is late
    clearTimeout(finalizeTimer);
    finalizeTimer = setTimeout(() => finalize(), 2500);
}

function watchToasts() {
    const attach = () => {
        const c = document.getElementById('toast-container');
        if (!c || c === watchedContainer) return;
        watchedContainer = c;
        toastObs?.disconnect();
        // toastr creates the container together with its first toast, so read what is already inside
        for (const n of c.children) noteToast(n);
        toastObs = new MutationObserver(muts => {
            for (const m of muts) for (const n of m.addedNodes) noteToast(n);
        });
        toastObs.observe(c, { childList: true });
    };
    new MutationObserver(attach).observe(document.body, { childList: true });
    attach();
}

// ---------------------------------------------------------------- pings

export function parseTargets(text) {
    return String(text || '').split('\n').map(l => l.trim()).filter(Boolean).map(line => {
        const [a, b] = line.includes('|') ? line.split('|').map(x => x.trim()) : [null, line];
        try {
            const u = new URL(b);
            return { name: a || u.host, url: u.href };
        } catch {
            return null;
        }
    }).filter(Boolean);
}

async function pingOnce(name, url, sameOrigin) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    const t0 = performance.now();
    let ok = false;
    try {
        const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal, ...(sameOrigin ? {} : { mode: 'no-cors' }) });
        ok = sameOrigin ? res.ok : true; // no-cors: an opaque reply still means the host answered
    } catch {
        ok = false;
    } finally {
        clearTimeout(timer);
    }
    data.pings.push({ t: Date.now(), target: name, ok, ms: Math.round(performance.now() - t0) });
}

/** GET a public JSON address from the browser: { status, json }. Never sends cookies or keys. */
async function getJson(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
        const res = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: ctrl.signal, headers: { Accept: 'application/json' } });
        let json = null;
        try { json = await res.json(); } catch { /* not JSON */ }
        return { status: res.status, json };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 1.5.2: asks the relay of the current connection how it is set up. DreamLand answers /health without a password
 * (keys loaded, regions it rotates through); cfset answers only "/" ({ ok: true }) without its password, so for it
 * this only says whether the worker is reachable. The relay password is never sent. Also logged as a ping.
 */
async function checkRelayHealth(r) {
    const t0 = performance.now();
    const t = Date.now();
    let rec;
    try {
        let { status, json } = await getJson(r.healthUrl);
        let info = status === 200 ? parseRelayHealth(json) : null;
        if (!info && r.kind === 'cf') {
            const root = await getJson(`${r.origin}/`);
            if (root.status === 200 && root.json?.ok === true) info = { app: 'basic' };
            else status = root.status;
        }
        rec = info ? { t, ok: true, ...info, err: null } : { t, ok: false, err: `응답 ${status}` };
    } catch (err) {
        rec = { t, ok: false, err: explainFetchError(err) };
    }
    rec.ms = Math.round(performance.now() - t0);
    data.relays[r.base] = rec;
    data.pings.push({ t, target: `${RELAY_KIND_LABEL[r.kind]} ${r.name}`, ok: rec.ok, ms: rec.ms });
    return rec;
}

async function runPings() {
    // 1.8.0: a phone cuts the network of background tabs, which was recorded as "no answer"
    if (document.visibilityState === 'hidden') return;
    const s = getSettings();
    data.lastPingAt = Date.now();
    const jobs = [];
    if (s.pingSillyTavern) jobs.push(pingOnce('SillyTavern 서버', '/version', true));
    for (const t of parseTargets(s.pingTargets)) jobs.push(pingOnce(t.name, t.url, false));
    const relay = s.relayHealth ? currentRelay() : null;
    if (relay) jobs.push(checkRelayHealth(relay));
    if (!jobs.length) return;
    await Promise.all(jobs);
    saveData();
    refreshBadge();
}

// ---------------------------------------------------------------- outside status (fetching)

const NANO_PROVIDER_URLS = [
    // SillyTavern 1.19.1 itself reads this (server side, without an API key) to list providers
    m => `https://nano-gpt.com/api/models/${encodeURIComponent(m)}/providers`,
    // the address in NanoGPT's provider-selection docs
    m => `https://api.nano-gpt.com/api/models/${encodeURIComponent(m)}/providers`,
];
const GOOGLE_INCIDENTS_URL = 'https://status.cloud.google.com/incidents.json';
const GOOGLE_PRODUCT_RE = /gemini|vertex|generative ai|agent platform/i;

/** "nanogpt/zai-org/GLM-4.6@provider" -> { model: "zai-org/GLM-4.6", provider: "provider" }. Exported for testing. */
export function nanoModelOf(key) {
    const k = String(key);
    if (!k.startsWith('nanogpt/')) return null;
    const rest = k.slice('nanogpt/'.length);
    const at = rest.lastIndexOf('@');
    return at > 0 ? { model: rest.slice(0, at), provider: rest.slice(at + 1) } : { model: rest, provider: '' };
}

function toMs(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
    const n = Number(v);
    if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
}

/**
 * Reads NanoGPT's /api/models/{id}/providers answer. A fixed provider uses its own row; automatic
 * routing averages the available providers. uptime.hourly is one success % per hour, oldest first,
 * ending with the hour that starts at lastHourStart (null = too few requests that hour).
 * Exported for testing.
 */
export function parseNanoProviders(json, provider = '', now = Date.now()) {
    const rows = Array.isArray(json?.providers) ? json.providers : [];
    if (!rows.length) return { hours: {}, uptimePct: null, ttftMs: null, providers: 0, supports: !!json?.supportsProviderSelection };
    const pick = provider
        ? rows.filter(r => String(r.provider).toLowerCase() === provider.toLowerCase())
        : rows.filter(r => r.available !== false);
    const sums = {};
    const counts = {};
    const ups = [];
    const ttfts = [];
    for (const r of pick) {
        const up = r.uptime || {};
        const hourly = Array.isArray(up.hourly) ? up.hourly : Array.isArray(r.hourly) ? r.hourly : [];
        const fraction = hourly.length && hourly.every(v => v == null || (v >= 0 && v <= 1)) && hourly.some(v => v != null && v > 0 && v < 1);
        let last = toMs(up.lastHourStart ?? r.lastHourStart);
        if (last == null) { const d = new Date(now); d.setMinutes(0, 0, 0); last = d.getTime() - HOUR; }
        last = Math.floor(last / HOUR) * HOUR;
        hourly.forEach((v, i) => {
            if (v == null || !Number.isFinite(Number(v))) return;
            const t = last - (hourly.length - 1 - i) * HOUR;
            const val = clamp(Number(v) * (fraction ? 100 : 1), 0, 100);
            sums[t] = (sums[t] || 0) + val;
            counts[t] = (counts[t] || 0) + 1;
        });
        const u = Number(up.uptimePct ?? r.uptimePct);
        if (Number.isFinite(u)) ups.push(u <= 1 && fraction ? u * 100 : u);
        const tt = Number(r.ttftMs);
        if (Number.isFinite(tt) && tt > 0) ttfts.push(tt);
    }
    const hours = {};
    for (const t of Object.keys(sums)) hours[t] = Math.round(sums[t] / counts[t] * 10) / 10;
    return {
        hours,
        uptimePct: ups.length ? Math.round(ups.reduce((a, b) => a + b, 0) / ups.length * 10) / 10 : null,
        ttftMs: median(ttfts),
        providers: pick.length,
        supports: !!json?.supportsProviderSelection,
    };
}

/** Keeps only Gemini/Vertex incidents that are ongoing or ended in the last 3 days, in a small shape. Exported for testing. */
export function compactIncidents(json, now = Date.now()) {
    const list = Array.isArray(json) ? json : Array.isArray(json?.incidents) ? json.incidents : [];
    const out = [];
    for (const inc of list) {
        const products = (inc.affected_products || []).map(p => p?.title || p?.current_title || '').filter(Boolean);
        const text = `${products.join(' ')} ${inc.service_name || ''}`;
        if (!GOOGLE_PRODUCT_RE.test(text)) continue;
        const end = inc.end ? Date.parse(inc.end) : null;
        if (end != null && now - end > 3 * DAY) continue;
        const locs = (inc.currently_affected_locations || inc.most_recent_update?.affected_locations || []).map(l => l?.id || l?.title).filter(Boolean);
        out.push({
            id: String(inc.id || inc.number || ''),
            begin: inc.begin, end: inc.end || null,
            severity: String(inc.severity || '').toLowerCase(),
            title: products.find(p => /gemini/i.test(p)) || products[0] || inc.service_name || '',
            products: products.slice(0, 6), locs: locs.slice(0, 40),
            desc: String(inc.external_desc || '').slice(0, 160),
        });
        if (out.length >= 20) break;
    }
    return out;
}

/** Drops stored public hours older than 14 days and entries for connections not looked at for 14 days. */
function trimExt(ext, now) {
    if (!ext?.nano) return;
    for (const [k, st] of Object.entries(ext.nano)) {
        if (!st || now - (st.t || 0) > 14 * DAY) { delete ext.nano[k]; continue; }
        for (const h of Object.keys(st.hours || {})) if (now - Number(h) > 14 * DAY) delete st.hours[h];
    }
}

function explainFetchError(err) {
    const m = String(err?.message || err);
    if (/proxy is disabled/i.test(m)) return '실리태번 CORS 프록시가 꺼져 있어요 (config.yaml enableCorsProxy)';
    if (/HTTP 40[13]/.test(m)) return `접근 거부 (${m}) — 키가 필요한 주소일 수 있어요`;
    if (/HTTP \d+/.test(m)) return `서버 응답 ${m}`;
    if (/abort|timeout/i.test(m)) return `시간 초과 (${Math.round((err?.timeoutMs || 10_000) / 1000)}초) — 인터넷이 느리거나 화면이 꺼져 있었을 수 있어요. 다음 확인 때 다시 불러와요`;
    if (err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(m)) return '브라우저가 막았어요 (CORS) 또는 연결 실패';
    return m.slice(0, 120);
}

async function fetchJson(url, sameOrigin = false, timeoutMs = 10_000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const opts = { cache: 'no-store', signal: ctrl.signal, headers: { Accept: 'application/json' } };
        if (!sameOrigin) opts.credentials = 'omit';
        const res = await fetch(url, opts);
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(/proxy is disabled/i.test(body) ? 'CORS proxy is disabled' : `HTTP ${res.status}`);
        }
        return await res.json();
    } catch (err) {
        if (ctrl.signal.aborted && err && typeof err === 'object') try { err.timeoutMs = timeoutMs; } catch { /* frozen */ }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Public status: straight from the browser first; if the browser blocks it and the user allowed it,
 * through SillyTavern's own CORS proxy (/proxy/<url>, needs enableCorsProxy in config.yaml).
 */
async function fetchPublic(urls, s, timeoutMs = 10_000) {
    let lastErr = null;
    for (const url of urls) {
        try {
            return { json: await fetchJson(url, false, timeoutMs), via: 'direct', url };
        } catch (err) {
            lastErr = err;
        }
    }
    if (s.extUseProxy) {
        for (const url of urls) {
            try {
                return { json: await fetchJson(`/proxy/${url}`, true, timeoutMs), via: 'proxy', url };
            } catch (err) {
                lastErr = err;
            }
        }
    }
    throw lastErr || new Error('no address');
}

let extRunning = false;

/** Fetches what the current connection needs (NanoGPT providers or Google incidents). Never throws. */
async function runExternal({ manual = false } = {}) {
    const s = getSettings();
    if (extRunning || (!s.extStatus && !manual)) return null;
    // 1.6.0: a phone pauses background tabs mid-download, which used to end as a 10 s time-out
    if (!manual && typeof document !== 'undefined' && document.visibilityState === 'hidden') return null;
    extRunning = true;
    const key = connKey();
    const now = Date.now();
    data.ext.lastAt = now;
    const result = { key, kind: null, ok: false, via: null, err: null };
    try {
        const nano = nanoModelOf(key);
        if (nano?.model) {
            result.kind = 'nano';
            const prev = data.ext.nano[key] || { hours: {} };
            try {
                const { json, via } = await fetchPublic(NANO_PROVIDER_URLS.map(f => f(nano.model)), s);
                const parsed = parseNanoProviders(json, nano.provider, now);
                data.ext.nano[key] = { ...parsed, hours: { ...(prev.hours || {}), ...parsed.hours }, t: now, via, err: null };
                Object.assign(result, { ok: true, via });
            } catch (err) {
                data.ext.nano[key] = { ...prev, t: prev.t || now, errAt: now, err: explainFetchError(err) };
                result.err = data.ext.nano[key].err;
            }
        } else if (usesGoogle(key)) {
            result.kind = 'google';
            try {
                const { json, via } = await fetchPublic([GOOGLE_INCIDENTS_URL], s, 30_000);
                data.ext.google = { t: now, via, incidents: compactIncidents(json, now), err: null };
                Object.assign(result, { ok: true, via });
            } catch (err) {
                data.ext.google = { ...(data.ext.google || { incidents: [] }), errAt: now, err: explainFetchError(err) };
                result.err = data.ext.google.err;
            }
        }
        saveData();
        refreshBadge();
        updateExtStatusLine();
    } finally {
        extRunning = false;
        paintDash();
    }
    if (manual) {
        if (!result.kind) toastr.info('지금 연결(NanoGPT·Vertex AI·Gemini 중계가 아님)은 공개 상태 정보가 없어요.', 'Server Pulse');
        else if (result.ok) toastr.success(`${result.kind === 'nano' ? 'NanoGPT 프로바이더 성공률' : 'Google Cloud 장애 공지'}를 불러왔어요 (${result.via === 'proxy' ? '실리태번 프록시 경유' : '브라우저에서 바로'}).`, 'Server Pulse');
        else toastr.warning(result.err || '불러오지 못했어요', '외부 상태');
    }
    return result;
}

/** One line for the settings panel and the dashboard: what the outside status for this connection looks like. */
function extStatusText(key = connKey()) {
    const s = getSettings();
    const nano = nanoModelOf(key);
    const proxyHint = s.extUseProxy ? '' : ' · 설정의 "실리태번 CORS 프록시로 다시 시도"를 켜면 될 수도 있어요';
    if (nano) {
        const st = data.ext.nano[key];
        if (!st) return s.extStatus ? 'NanoGPT: 아직 안 불러왔어요' : 'NanoGPT: 꺼져 있어요';
        const when = st.t ? new Date(st.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '-';
        if (st.err && (!st.t || (st.errAt || 0) >= st.t)) return `NanoGPT: 못 불러왔어요 — ${st.err}${/CORS/.test(st.err) ? proxyHint : ''}`;
        const n = Object.keys(st.hours || {}).length;
        return `NanoGPT: ${when} 불러옴 (${st.via === 'proxy' ? '프록시' : '브라우저'}) · 프로바이더 ${st.providers}곳 · 24시간 성공률 ${st.uptimePct ?? '-'}% · 첫 글자 ${fmtMs(st.ttftMs)} · 시간별 기록 ${n}시간`;
    }
    if (usesGoogle(key)) {
        const g = data.ext.google;
        if (!g) return s.extStatus ? 'Google Cloud: 아직 안 불러왔어요' : 'Google Cloud: 꺼져 있어요';
        const failed = g.err && (!g.t || (g.errAt || 0) >= g.t);
        if (failed && !g.t) return `Google Cloud: 못 불러왔어요 — ${g.err}${/CORS/.test(g.err) ? proxyHint : ''}`;
        const now = Date.now();
        const open = (g.incidents || []).filter(i => !i.end || Date.parse(i.end) > now).length;
        const when = new Date(g.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        // 1.6.0: a failed refresh keeps showing what the last good one found
        return `Google Cloud: ${when} 불러옴 (${g.via === 'proxy' ? '프록시' : '브라우저'}) · 진행 중인 Gemini·Vertex 장애 ${open}건${failed ? ` · 방금 다시 불러오기는 실패: ${g.err}` : ''}`;
    }
    return '지금 연결은 공개 상태 정보가 없어요 (NanoGPT, Vertex AI, Gemini 중계만 지원)';
}

function updateExtStatusLine() {
    const el = document.getElementById('sp_ext_status');
    if (el) el.textContent = extStatusText();
}

// ---------------------------------------------------------------- NanoGPT: whose 429 is it?

let lastCreditCheck = 0;

/**
 * SillyTavern shows only the HTTP status text for a NanoGPT error ("Too Many Requests"), not NanoGPT's code,
 * so a 429 can be the server or my own subscription limit. ST 1.19 has /api/nanogpt/credits (balance and
 * subscription usage, read on the ST server with the saved key): if the subscription's daily or weekly
 * allowance is used up, the 429 was mine. Exported for testing.
 */
export function limitFromCredits(c) {
    if (!c || typeof c !== 'object') return null;
    const sub = c.subscription;
    if (sub?.active && !sub.allowOverage) {
        const out = (u) => u && (u.remaining <= 0 || u.percentUsed >= 100);
        if (out(sub.daily_tokens)) return '구독 하루 토큰 한도';
        if (out(sub.weekly_tokens)) return '구독 주간 토큰 한도';
    }
    if (!sub?.active && Number.isFinite(c.usd_balance) && c.usd_balance <= 0 && !(c.nano_balance > 0)) return '잔액 없음';
    return null;
}

async function checkNanoLimit(rec) {
    const s = getSettings();
    if (!s.nanoLimitCheck || rec.cls !== 'quota' || !String(rec.key).startsWith('nanogpt/')) return;
    if (Date.now() - lastCreditCheck < 5 * MIN) {
        // A recent check already found the limit: the same goes for this one
        if (lastCreditCheck && checkNanoLimit.why) Object.assign(rec, { cls: checkNanoLimit.why === '잔액 없음' ? 'config' : 'limit', limitWhy: checkNanoLimit.why });
        return;
    }
    lastCreditCheck = Date.now();
    checkNanoLimit.why = null;
    try {
        const res = await fetch('/api/nanogpt/credits', { method: 'POST', headers: SillyTavern.getContext().getRequestHeaders(), body: '{}' });
        if (!res.ok) return; // older ST or no key
        const why = limitFromCredits(await res.json());
        checkNanoLimit.why = why;
        if (why) {
            rec.cls = why === '잔액 없음' ? 'config' : 'limit';
            rec.limitWhy = why;
            saveData();
            refreshBadge();
        }
    } catch (err) {
        console.debug(LOG, 'credits check', err);
    }
}

// ---------------------------------------------------------------- API probe

let probeRunning = false;
const PROBE_FAIL_TITLE = 'API 측정 실패';
const DEFAULT_PROBE_SYSTEM = 'This is an automated server health check. Reply with exactly: OK';
const DEFAULT_PROBE_USER = 'ping';

/**
 * Extra request fields a connection profile does not carry by itself (checked against SillyTavern 1.19.1).
 * Vertex AI: without a preset the auth mode is not sent, so the server falls back to Express (API key)
 * mode and Google rejects service-account setups with "API keys are not supported by this API".
 * NanoGPT: the chosen provider is a separate setting; send it only when the profile uses the same model.
 * Only fields that match the profile's own source are added.
 */
function profileOverrides(profileId) {
    const ctx = SillyTavern.getContext();
    const cc = ctx.chatCompletionSettings || {};
    const out = {};
    const profile = ctx.extensionSettings.connectionManager?.profiles?.find(p => p.id === profileId);
    if (!profile) return out;
    const source = ctx.CONNECT_API_MAP?.[profile.api]?.source || profile.api;
    if (source === 'vertexai') {
        if (cc.vertexai_auth_mode) out.vertexai_auth_mode = cc.vertexai_auth_mode;
        if (cc.vertexai_express_project_id) out.vertexai_express_project_id = cc.vertexai_express_project_id;
        // 1.19 sends the profile's "api-url" as the region; fill it from settings when the profile has none
        if (!profile['api-url'] && cc.vertexai_region) out.vertexai_region = cc.vertexai_region;
    }
    if (source === 'nanogpt' && cc.nanogpt_provider && (!profile.model || profile.model === cc.nanogpt_model)) {
        out.nanogpt_provider = cc.nanogpt_provider;
    }
    return out;
}

/**
 * Sends ONLY the given system + user messages.
 * With a profile: the profile's API, model, key and proxy are used; the profile's preset
 * (prompt order, samplers) and instruct template are skipped unless usePreset is on.
 * Without a profile: falls back to the current connection via generateRaw (no chat, no character card).
 */
async function callLLM(system, user, maxTokens, profileId, usePreset = false) {
    const ctx = SillyTavern.getContext();
    if (profileId && ctx.ConnectionManagerRequestService) {
        const res = await ctx.ConnectionManagerRequestService.sendRequest(
            profileId,
            [{ role: 'system', content: system }, { role: 'user', content: user }],
            maxTokens,
            { stream: false, extractData: true, includePreset: !!usePreset, includeInstruct: !!usePreset },
            profileOverrides(profileId),
        );
        return typeof res === 'string' ? res : (res?.content ?? '');
    }
    return await ctx.generateRaw({ systemPrompt: system, prompt: user, responseLength: maxTokens });
}

function profileName(id) {
    if (!id) return '';
    const p = SillyTavern.getContext().extensionSettings.connectionManager?.profiles?.find(x => x.id === id);
    return p?.name || '';
}

/**
 * Probe result class. A probe asks for a few tokens only, so an empty answer (thinking models
 * spend them all; Gemini then says "Candidate text empty") still proves the server answered.
 * Exported for testing.
 */
export function probeClass(errMsg) {
    if (!errMsg) return 'ok';
    const cls = classifyError(errMsg);
    if (cls === 'empty') return 'ok';
    return cls;
}

/**
 * Sends a tiny real request to the API and records success and latency.
 * Results are stored under the connection that was really measured (1.8.1). When that is not the one in use,
 * the prediction borrows them only as far as the two are alike (similarEvents).
 */
async function runProbe({ manual = false } = {}) {
    const s = getSettings();
    if (probeRunning || pending) {
        if (manual) toastr.info('생성 중이라 나중에 측정할게요.');
        return null;
    }
    probeRunning = true;
    const now = Date.now();
    data.lastProbeAt = now;
    const via = profileName(s.probeProfileId);
    const key = (via && await savedProfileKey(x => x.id === s.probeProfileId)) || connKey();
    if (!manual) {
        // A real generation recently? That already tells us how the server is doing: save the request
        const recent = data.gens.some(g => g.key === key && !g.stopped && now - g.t < s.probeIntervalMin * MIN);
        if (recent) {
            probeRunning = false;
            return null;
        }
    }
    const t0 = performance.now();
    let empty = false;
    let error = '';
    let cls = 'ok';
    try {
        const text = await callLLM(
            String(s.probeSystem || '').trim() || DEFAULT_PROBE_SYSTEM,
            String(s.probeUser || '').trim() || DEFAULT_PROBE_USER,
            s.probeMaxTokens || 16,
            via ? s.probeProfileId : '',
            s.probeUsePreset,
        );
        empty = !String(text || '').trim();
    } catch (err) {
        const msg = err?.cause?.message || err?.message || String(err);
        cls = probeClass(msg);
        if (cls === 'ok') empty = true;
        else error = msg.slice(0, 200);
    } finally {
        probeRunning = false;
        paintDash();
    }
    // A filtered reply still proves the server is up
    const ok = cls === 'ok' || cls === 'blocked';
    const rec = { t: now, key, ok, cls, ms: Math.round(performance.now() - t0), empty, via, error };
    data.probes.push(rec);
    saveData();
    refreshBadge();
    if (manual) {
        if (ok) toastr.success(`API 응답 ${fmtMs(rec.ms)}${via ? ` (${via} 경유)` : ''}`, 'Server Pulse');
        else toastr.error(`${CLASS_LABEL[cls] || ''}: ${error || '응답 없음'}`, PROBE_FAIL_TITLE);
    }
    return rec;
}

// ---------------------------------------------------------------- rating

let ratingToast = null;

/** The latest real generation of this connection that the rating will be about. */
function lastGenFor(key) {
    return data.gens.filter(g => g.key === key && !g.stopped && !g.ghost).at(-1);
}

/**
 * Records a rating. With `mesDate` (a chat message's send_date) the rating is about that message:
 * it is tied to the generation that produced it and stored at that generation's time, and rating the
 * same message again replaces the earlier rating. Without it, it is about the latest reply.
 */
function addRating(input, source = 'manual', mesDate = null) {
    const cat = parseRating(input);
    if (!cat) return null;
    const now = Date.now();
    let gen = null;
    if (mesDate != null) {
        gen = data.gens.filter(g => g.mesDate === String(mesDate)).at(-1) || null;
        data.ratings = data.ratings.filter(r => r.mesDate !== String(mesDate) && !(gen && r.genT === gen.t));
    } else {
        const last = lastGenFor(connKey());
        // Tie the rating to the reply it is about, if that reply was recent
        if (last && now - last.t < 2 * HOUR) gen = last;
        // 1.8.0: pressing again changes the rating instead of adding another one. "No reply" may be about a
        // later attempt, so it leaves a rating made on the message itself alone.
        if (gen) data.ratings = data.ratings.filter(r => r.genT !== gen.t || (cat === 'noreply' && r.source === 'message'));
        else data.ratings = data.ratings.filter(r => r.genT || r.mesDate || r.key !== connKey() || now - r.t > 2 * MIN); // changed my mind right away
        if (gen?.mesDate && cat !== 'noreply') mesDate = gen.mesDate;
    }
    const rec = { t: gen ? gen.t : now, key: gen ? gen.key : connKey(), cat, genT: gen?.t, source };
    if (mesDate != null) rec.mesDate = String(mesDate);
    data.ratings.push(rec);
    data.lastPromptAt = now;
    saveData();
    refreshBadge();
    markRatedMessages();
    return cat;
}

/** What the latest reply was rated, if it was. */
function lastRatingCat() {
    const last = lastGenFor(connKey());
    return last && Date.now() - last.t < 2 * HOUR ? data.ratings.filter(r => r.genT === last.t).at(-1)?.cat : null;
}

function rateButtonsHtml(current = null) {
    return Object.entries(RATE).map(([id, r]) => `<button type="button" class="sp-rate-btn sp-r-${id}${current === id ? ' sp-on' : ''}" data-cat="${id}" title="${esc(r.desc)}"><span>${r.emoji}</span>${esc(r.label)}</button>`).join('');
}

function showRatingPrompt() {
    if (ratingToast) return;
    data.lastPromptAt = Date.now();
    saveData();
    const html = `<div class="sp-prompt">방금 답장 어땠어요? <small>(${esc(prettyKey(connKey()))})</small>
        <div class="sp-rates">${rateButtonsHtml()}</div>
        <button type="button" class="sp-skip sp-btn">건너뛰기</button></div>`;
    ratingToast = toastr.info(html, 'Server Pulse', {
        escapeHtml: false, timeOut: 90_000, extendedTimeOut: 30_000, tapToDismiss: false, closeButton: true,
        onHidden: () => { ratingToast = null; },
    });
    ratingToast?.find?.('.sp-skip').on('click', (e) => { e.stopPropagation(); closeRatingToast(); });
}

/**
 * Closes the rating toast for sure. toastr.clear() refuses to hide a toast that contains the
 * focused element, and the clicked button is focused, so blur first and remove it directly.
 */
function closeRatingToast(delay = 0) {
    const t = ratingToast;
    ratingToast = null;
    if (!t) return;
    if (t[0]?.contains(document.activeElement)) document.activeElement.blur();
    setTimeout(() => {
        try {
            t.fadeOut(200, () => t.remove());
        } catch {
            t.remove?.();
        }
    }, delay);
}

/** Optional (off by default): asks right after a reply arrived, at most once per interval. */
function maybePrompt() {
    const s = getSettings();
    if (!s.enabled || !s.autoAsk || !s.ratingIntervalMin || ratingToast) return;
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    if (now - data.lastPromptAt < s.ratingIntervalMin * MIN) return;
    const gensSince = data.gens.filter(g => g.t > data.lastPromptAt && !g.stopped).length;
    if (gensSince < Math.max(1, s.ratingMinGens)) return;
    showRatingPrompt();
}

// ---------------------------------------------------------------- per-message rating button

const MES_RATE = QUALITY; // on a message the reply arrived, so "no reply" is not offered here

function mesButtonHtml() {
    return '<div title="이 답장 평가 (Server Pulse)" class="mes_button sp_mes_rate fa-solid fa-heart-pulse" data-i18n="[title]Rate this reply"></div>';
}

/** Puts the button next to the pencil on every message: into the template (new messages) and existing ones. */
function installMesButtons() {
    const on = getSettings().enabled && getSettings().mesButton;
    document.body.classList.toggle('sp-mes-rate-off', !on);
    const add = (buttons) => {
        if (!buttons || buttons.querySelector(':scope > .sp_mes_rate')) return;
        const edit = buttons.querySelector(':scope > .mes_edit');
        const tmp = document.createElement('div');
        tmp.innerHTML = mesButtonHtml();
        buttons.insertBefore(tmp.firstElementChild, edit || null);
    };
    add(document.querySelector('#message_template .mes_buttons'));
    document.querySelectorAll('#chat .mes .mes_buttons').forEach(add);
    markRatedMessages();
}

function ratingForMessage(mesId) {
    const msg = SillyTavern.getContext().chat?.[mesId];
    if (!msg || msg.send_date == null) return null;
    return data.ratings.filter(r => r.mesDate === String(msg.send_date)).at(-1) || null;
}

/** Shows the chosen emoji on messages that already have a rating. */
function markRatedMessages() {
    const chat = SillyTavern.getContext().chat;
    const byDate = new Map(data.ratings.filter(r => r.mesDate != null && RATE[r.cat]).map(r => [r.mesDate, r]));
    document.querySelectorAll('#chat .mes[mesid]').forEach(mes => {
        const btn = mes.querySelector('.sp_mes_rate');
        if (!btn) return;
        const r = byDate.get(String(chat?.[Number(mes.getAttribute('mesid'))]?.send_date));
        btn.classList.toggle('sp-rated', !!r);
        if (r) {
            btn.dataset.emoji = RATE[r.cat].emoji;
            btn.title = `${RATE[r.cat].label}(으)로 평가함 · 눌러서 바꾸기`;
        } else {
            delete btn.dataset.emoji;
            btn.title = '이 답장 평가 (Server Pulse)';
        }
    });
}

function closeMesBars(except) {
    document.querySelectorAll('#chat .sp-mes-bar').forEach(b => { if (b !== except) b.remove(); });
}

function toggleMesBar(btn) {
    const mes = btn.closest('.mes');
    if (!mes) return;
    const open = mes.querySelector('.sp-mes-bar');
    closeMesBars();
    if (open) return;
    const current = ratingForMessage(Number(mes.getAttribute('mesid')));
    const bar = document.createElement('div');
    bar.className = 'sp-mes-bar';
    bar.innerHTML = `<span class="sp-mes-q">이 답장은?</span>${MES_RATE.map(id => `<button type="button" class="sp-mes-pick sp-r-${id}${current?.cat === id ? ' sp-on' : ''}" data-cat="${id}" title="${esc(RATE[id].desc)}"><span>${RATE[id].emoji}</span>${esc(RATE[id].label)}</button>`).join('')}<button type="button" class="sp-mes-x" title="닫기" aria-label="닫기">✕</button>`;
    const anchor = mes.querySelector('.mes_text');
    (anchor?.parentElement || mes).insertBefore(bar, anchor ? anchor.nextSibling : null);
}

function onMesBarPick(btn) {
    const mes = btn.closest('.mes');
    const msg = SillyTavern.getContext().chat?.[Number(mes?.getAttribute('mesid'))];
    if (!msg) return;
    const cat = addRating(btn.dataset.cat, 'message', msg.send_date ?? `t${Date.now()}`);
    closeMesBars();
    if (cat) toastr.success(`${RATE[cat].emoji} ${esc(RATE[cat].label)}(으)로 기록했어요.`, '', { timeOut: 1500 });
}

// ---------------------------------------------------------------- UI: colours, badge & dashboard

/** 1.8.0: our panels use their own light or dark colours. Which one: light text on the theme = dark panels. */
function syncTone() {
    const c = (getComputedStyle(document.body).color.match(/[\d.]+/g) || []).map(Number);
    const light = c.length >= 3 && (c[0] * 299 + c[1] * 587 + c[2] * 114) / 1000 < 128;
    document.documentElement.dataset.spTone = light ? 'light' : 'dark';
}

let badgeTimer = null;

/** Settings events come in bursts: predict once after the last one. */
function queueBadge() {
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(refreshBadge, 250);
}

function refreshBadge() {
    const s = getSettings();
    let el = document.getElementById('sp_badge');
    const show = s.enabled && s.showBadge;
    if (!show) el?.remove();
    if (!show && !document.getElementById('sp_dash')) return;
    syncTone();
    const p = predict(data, s, connKey(), Date.now());
    paintDash(p);
    if (!show) return;
    if (!el) {
        el = document.createElement('div');
        el.id = 'sp_badge';
        el.setAttribute('role', 'button');
        el.tabIndex = 0;
        bindTap(el, openDashboard);
        el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDashboard(); } });
    }
    // Keep it the last child of body so later overlays from themes do not end up on top of it
    if (el.parentElement !== document.body || document.body.lastElementChild !== el) document.body.appendChild(el);
    el.className = `sp-badge sp-pos-${s.badgePos || 'top-right'} ${p.label.cls}`;
    el.style.setProperty('--sp-v', p.pReply == null ? 0 : Math.round(p.pReply * 100));
    // Worry first: my key's limit, then an outage (mine or announced), then reply quality
    const flag = p.limit ? '🔒' : (p.outage || p.incident) ? '⚠️' : p.relay?.problem ? '🔧' : p.mood?.emoji || '';
    el.innerHTML = `<span class="sp-ring"></span><b>${p.pReply == null ? '?' : pct(p.pReply)}</b>${flag ? `<span class="sp-mood">${flag}</span>` : ''}`;
    el.title = `${verdictOf(p).head}\n${p.reasons.join('\n')}\n클릭하면 자세히`;
    el.setAttribute('aria-label', `서버 상태: ${p.pReply == null ? '기록 없음' : `답장이 올 확률 ${pct(p.pReply)}`}. 대시보드 열기`);
}

/** The one-line answer to "should I send now?". */
function verdictOf(p) {
    if (p.limit) return { head: '내 키 한도가 찼어요', sub: '서버 문제가 아니에요. 한도가 풀리면 다시 보내세요.' };
    if (p.pReply == null) return { head: '아직 기록이 없어요', sub: '답장을 몇 번 받으면 예측이 시작돼요.' };
    if (p.outage || p.incident) return { head: '지금은 장애 중으로 보여요', sub: p.outage ? `보통 ${fmtMin(p.outage.moreMin)} 정도 더 가요.` : 'Google이 장애를 공지했어요.' };
    const head = p.pReply >= 0.85 ? '지금 보내도 괜찮아요' : p.pReply >= 0.65 ? '보내 볼 만해요' : p.pReply >= 0.4 ? '조금 기다리는 게 좋아요' : '지금은 쉬었다 보내세요';
    return { head, sub: p.labelWhy ? `${p.labelWhy}.`.replace('..', '.') : '' };
}

const DASH_TABS = { hours: '시간대', quality: '답장 질', log: '기록', links: '연결', proof: '예측 성적' };
const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
/** What the open dashboard shows; survives repaints. hour: -1 = now, else index into the forecast. */
let dash = { tab: 'hours', hour: -1, cell: null, more: false, p: null };

const emptyHtml = text => `<p class="sp-empty">${text}</p>`;
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** One record line: name, value on the right, a bar, then small facts. Fits a phone without sideways scrolling. */
function rowHtml({ name, value = '', frac = null, cls = 'sp-none', bar = '', facts = [] }) {
    const track = bar || (frac == null ? '' : `<div class="sp-track"><i class="${cls}" style="width:${Math.round(frac * 100)}%"></i></div>`);
    const f = facts.filter(Boolean);
    return `<li class="sp-row"><div class="sp-row-top"><span class="sp-row-name">${name}</span><b class="sp-row-val ${cls}">${value}</b></div>${track}${f.length ? `<div class="sp-facts">${f.map(x => `<span>${x}</span>`).join('')}</div>` : ''}</li>`;
}
const listHtml = rows => `<ul class="sp-list">${rows.join('')}</ul>`;
/** Colour for a plain success rate (no quality in it). */
const rateCls = r => (r == null ? 'sp-none' : r >= 0.95 ? 'sp-great' : r >= 0.85 ? 'sp-good' : r >= 0.65 ? 'sp-mid' : r >= 0.4 ? 'sp-bad' : 'sp-awful');

function groupBy(items, field) {
    const m = new Map();
    for (const x of items) {
        if (!m.has(x[field])) m.set(x[field], []);
        m.get(x[field]).push(x);
    }
    return [...m];
}

/** The next 24 hours as a clock face, "now" at the top. Bar length = chance of a reply, colour = overall verdict. */
function dialHtml(p) {
    const R0 = 66;
    const R1 = 104;
    const at = (r, deg) => { const a = (deg - 90) * Math.PI / 180; return `${(130 + r * Math.cos(a)).toFixed(1)} ${(130 + r * Math.sin(a)).toFixed(1)}`; };
    const wedge = (r, i) => { const a = i * 15 + 1.5; const b = (i + 1) * 15 - 1.5; return `M${at(R0, a)}L${at(r, a)}A${r} ${r} 0 0 1 ${at(r, b)}L${at(R0, b)}A${R0} ${R0} 0 0 0 ${at(R0, a)}Z`; };
    const bars = p.forecast.map((f, i) => `<g class="sp-hour ${labelFor(f.score).cls}${dash.hour === i ? ' sp-on' : ''}" data-act="hour:${i}"><path class="sp-hour-bg" d="${wedge(R1, i)}"/>${f.reply == null ? '' : `<path class="sp-hour-v" d="${wedge(Math.round(R0 + 4 + (R1 - R0 - 4) * f.reply), i)}"/>`}</g>`).join('');
    const labels = p.forecast.map((f, i) => {
        const h = new Date(f.t).getHours();
        if (h % 3) return '';
        const [x, y] = at(117, i * 15 + 7.5).split(' ');
        return `<text x="${x}" y="${y}">${h}</text>`;
    }).join('');
    const f = p.forecast[dash.hour];
    const reply = f ? f.reply : p.pReply;
    const cls = f ? labelFor(f.score).cls : p.label.cls;
    const text = f ? hourText(f) : '지금';
    return `<div class="sp-dial" role="slider" tabindex="0" data-focus="dial" aria-label="앞으로 24시간 답장이 올 확률" aria-valuemin="-1" aria-valuemax="23" aria-valuenow="${dash.hour}" aria-valuetext="${esc(text)} ${reply == null ? '기록 없음' : pct(reply)}">
        <svg viewBox="0 0 260 260" aria-hidden="true">${bars}<path class="sp-nowmark" d="M130 ${130 - R1 - 4}l-5 -8h10z"/><g class="sp-hourlab">${labels}</g></svg>
        <div class="sp-dial-mid ${cls}" data-act="hour:-1"><span>${f ? `${new Date(f.t).getHours()}시` : '지금'}</span><strong>${reply == null ? '?' : Math.round(reply * 100)}${reply == null ? '' : '<small>%</small>'}</strong></div>
    </div>`;
}

function hourText(f) {
    const now = new Date();
    const d = new Date(f.t);
    return `${d.getDate() === now.getDate() ? '오늘' : '내일'} ${d.getHours()}시`;
}

/** About the tapped hour, or when to send. */
function dialNote(p) {
    const f = p.forecast[dash.hour];
    if (f) {
        if (f.reply == null) return '아직 이 시간대 기록이 없어요.';
        const why = f.quota >= 0.15 ? '429가 잦아요.' : f.overload >= 0.15 ? '과부하가 잦아요.' : f.hang >= 0.15 ? '빈 답장과 무한 대기가 잦아요.' : '';
        const q = f.qneff >= 2 ? `답장이 오면 ${QUALITY.slice().reverse().map(k => `${RATE[k].emoji} ${pct(f.dist[k])}`).join(' ')}` : '';
        return `${why} ${q}`.trim();
    }
    const known = p.forecast.filter(x => x.reply != null);
    if (known.length < 3) return '기록이 쌓이면 어느 시간이 나은지 알려 드려요.';
    const sorted = [...known].sort((a, b) => b.score - a.score);
    const worst = sorted.at(-1);
    // Nearly equal hours: naming a "best" one would be noise
    if (sorted[0].score - worst.score < 0.25) return '지금 기록으로는 시간대별 차이가 거의 없어요.';
    const best = sorted.slice(0, 3).sort((a, b) => a.t - b.t).map(x => `${new Date(x.t).getHours()}시`).join(', ');
    let why = '';
    if (worst.reply < 0.8) why = `${worst.quota >= 0.15 ? '429' : worst.overload >= 0.15 ? '과부하' : '답장 안 옴'} ${pct(1 - worst.reply)}`;
    else if (worst.qneff >= 2 && worst.dist.broken >= 0.25) why = `캐붕 ${pct(worst.dist.broken)}`;
    else if (worst.qneff >= 2 && worst.dist.dull >= 0.45) why = `노잼 ${pct(worst.dist.dull)}`;
    return `<b>${best}</b>가 잘 될 것 같아요.${why ? ` <b>${new Date(worst.t).getHours()}시</b>는 피하는 게 좋아요 (${why}).` : ''}`;
}

function qualityBar(counts, big = false) {
    return `<div class="sp-qbar${big ? ' sp-big' : ''}">${QUALITY.slice().reverse().filter(q => counts[q] > 0).map(q => `<i class="sp-r-${q}" style="flex:${counts[q]}"></i>`).join('')}</div>`;
}

function heatmapHtml(now, s, key) {
    const cells = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ sw: 0, sf: 0, n: 0 })));
    for (const e of serverEvents(data, key, now)) {
        const d = new Date(e.t);
        const w = decay(now - e.t, s.halfLifeDays || 21) * e.bw;
        const c = cells[d.getDay()][d.getHours()];
        c.sw += w;
        c.sf += w * e.fail;
        c.n++;
    }
    const rate = c => (c.sw ? 1 - c.sf / c.sw : null);
    const rows = cells.map((row, di) => `<span class="sp-hm-day">${DAYS[di]}</span>${row.map((c, h) => {
        const id = `${di}-${h}`;
        // Few records = paler, so one lucky reply does not look like a sure thing
        const o = c.sw ? clamp(0.35 + c.sw / 4, 0.35, 1).toFixed(2) : 1;
        return `<i class="${c.sw ? rateCls(rate(c)) : 'sp-hm-0'}${dash.cell === id ? ' sp-on' : ''}" style="opacity:${dash.cell === id ? 1 : o}" data-act="cell:${id}"></i>`;
    }).join('')}`).join('');
    const [cd, ch] = (dash.cell || '').split('-').map(Number);
    const c = dash.cell ? cells[cd][ch] : null;
    const note = !c ? '칸을 누르면 그 시간의 기록을 볼 수 있어요. 옅은 칸은 기록이 적어요.'
        : `<b>${DAYS[cd]}요일 ${ch}시</b> ${c.n ? `답장이 온 비율 ${pct(rate(c))} (기록 ${c.n}건)` : '아직 기록이 없어요.'}`;
    return `<div class="sp-heat" role="group" tabindex="0" data-focus="heat" aria-label="요일과 시간별 답장이 온 비율. 방향키로 움직여요">${rows}<span></span>${Array.from({ length: 24 }, (_, h) => `<span class="sp-hm-lab">${h % 6 === 0 ? h : ''}</span>`).join('')}</div>
        <p class="sp-note" aria-live="polite">${note}</p>`;
}

function hoursTab(p, now, s, key) {
    return `<h4>요일과 시간별 답장이 온 비율</h4>${heatmapHtml(now, s, key)}`;
}

function qualityTab(p, now) {
    const d = p.quality.dist;
    const legend = QUALITY.slice().reverse().map(q => `<span><i class="sp-r-${q}"></i>${RATE[q].label} <b>${pct(d[q])}</b></span>`).join('');
    const rows = groupBy(data.ratings.filter(x => now - x.t <= 14 * DAY), 'key').map(([k, rs]) => {
        const c = Object.fromEntries(Object.keys(RATE).map(id => [id, rs.filter(r => r.cat === id).length]));
        const came = QUALITY.reduce((n, q) => n + c[q], 0);
        return rowHtml({
            name: esc(prettyKey(k)), value: `${rs.length}개`, bar: came ? qualityBar(c) : '',
            facts: Object.keys(RATE).reverse().filter(id => c[id]).map(id => `${RATE[id].emoji} ${RATE[id].label} ${c[id]}`),
        });
    });
    return `<h4>지금 답장이 온다면</h4>${qualityBar(d, true)}<div class="sp-legend">${legend}</div>
        <p class="sp-note">${p.quality.rated ? `평가와 자동 감지 ${p.qualityEvents}건으로 계산했어요.` : '아직 평가가 없어서 기본값이에요. 답장을 평가하면 내 기준에 맞춰져요.'}</p>
        <h4>연결별 내 평가, 최근 14일</h4>${rows.length ? listHtml(rows) : emptyHtml('아직 평가가 없어요. AI 메시지의 연필 옆 단추나 위의 평가 버튼으로 남겨 보세요.')}`;
}

function logTab(p, now) {
    const day = data.gens.filter(g => now - g.t <= DAY && !g.stopped && !g.ghost);
    const rows = groupBy(day, 'key').map(([k, gs]) => {
        const c = (...cls) => gs.filter(g => cls.includes(outcomeOf(g))).length;
        const ok = gs.filter(g => outcomeOf(g) === 'ok');
        const counted = gs.filter(g => FAIL_WEIGHT[outcomeOf(g)] != null);
        const rate = counted.length ? 1 - counted.reduce((x, g) => x + FAIL_WEIGHT[outcomeOf(g)], 0) / counted.length : null;
        const ttft = median(ok.map(g => g.ttft));
        const n = (label, v) => (v ? `${label} ${v}` : '');
        return rowHtml({
            name: esc(prettyKey(k)), value: rate == null ? '계산 안 함' : pct(rate), frac: rate, cls: rateCls(rate),
            facts: [`생성 ${gs.length}번`, n('429', c('quota')), n('과부하·끊김', c('overload', 'network', 'cut')), n('빈 답장·무한 대기', c('empty', 'hang')),
                n('차단', c('blocked')), n('내 키·설정 문제', c('config', 'limit')), n('기타', c('other')),
                ok.length ? (ttft != null ? `첫 글자 ${fmtMs(ttft)}` : `응답 ${fmtMs(median(ok.map(g => g.ms)))}`) : ''],
        });
    });
    const fails = day.filter(g => outcomeOf(g) !== 'ok' || g.sus || g.masked).slice(-8).reverse().map(g => {
        const c = outcomeOf(g);
        const cls = ['config', 'limit', 'blocked'].includes(c) ? 'sp-none' : c === 'quota' || c === 'ok' ? 'sp-bad' : 'sp-awful';
        const label = c !== 'ok' ? CLASS_LABEL[c] || c : g.sus ? '망가져 보임' : CLASS_LABEL.masked;
        const tries = g.relay?.tries ? `중계 ${g.relay.tries}번 시도` : g.relay?.rounds > 1 ? `중계 ${g.relay.rounds}번 돌림` : '';
        const note = c === 'ok' ? (g.sus || (g.masked ? `${fmtMs(g.ttft ?? g.ms)} 걸림` : '')) : [g.err, tries].filter(Boolean).join(' / ');
        return `<li><time>${clock(g.t)}</time><div><b class="${cls}">${esc(label)}</b>${note ? `<small>${esc(note)}</small>` : ''}</div></li>`;
    });
    return `<h4>연결별 답장이 온 비율, 최근 24시간</h4>${rows.length ? listHtml(rows) : emptyHtml('최근 24시간 생성 기록이 없어요.')}
        <h4>최근 문제</h4>${fails.length ? `<ul class="sp-events">${fails.join('')}</ul>` : emptyHtml('최근 24시간 동안 문제가 없었어요.')}`;
}

/** 1.5.2: what the relay of this connection reported, and what the extension can't see through it. */
function relayDashHtml(info, now) {
    if (!info) return '';
    const r = info.relay;
    const h = info.health;
    const name = `${esc(r.name)}${r.region ? ` (${esc(regionLabel(r.kind, r.region))}부터)` : ''}`;
    const facts = !h ? [getSettings().relayHealth ? '아직 확인 전이에요. 핑 간격을 켜 두면 확인해요.' : '설정에서 중계 상태 확인이 꺼져 있어요.']
        : !h.ok ? [esc(h.err || ''), `${fmtMin((now - h.t) / MIN)} 전 확인`]
            : [h.app === 'dreamland' ? `구글 키 ${h.googleKeys ?? '-'}개${h.studioKeys ? ` + AI Studio ${h.studioKeys}개` : ''}` : '살아 있는지만 확인할 수 있는 중계예요',
                h.regions?.length ? `지역 ${h.regions.length}곳` : '', h.colo ? `받은 곳 ${esc(h.colo)}` : '', `${fmtMin((now - h.t) / MIN)} 전 확인`];
    return `<h4>중계</h4>${listHtml([rowHtml({ name, value: !h ? '모름' : h.ok ? '응답' : '무응답', cls: !h ? 'sp-none' : h.ok ? 'sp-great' : 'sp-awful', facts })])}
        <p class="sp-note">실제로 어느 지역·키가 답했는지는 실리태번이 알려 주지 않아요. 평소보다 한참 늦게 온 답장은 중계가 뒤에서 다시 보낸 것으로 보고 조금 반영해요.</p>`;
}

function extDashHtml(key) {
    if (!nanoModelOf(key) && !usesGoogle(key)) return '';
    const now = Date.now();
    const list = !usesGoogle(key) ? [] : (data.ext.google?.incidents || []).slice(0, 4).map(i => {
        const on = !i.end || Date.parse(i.end) > now;
        const when = new Date(i.begin).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        const locs = i.locs?.length ? `${i.locs.slice(0, 5).join(', ')}${i.locs.length > 5 ? ' 외' : ''}` : '';
        return `<li><time>${on ? '진행 중' : '끝남'}</time><div><b class="${on ? 'sp-awful' : 'sp-none'}">${esc(i.title)}</b><small>${esc([when, locs].filter(Boolean).join(' / '))}</small></div></li>`;
    });
    return `<div class="sp-h"><h4>외부 공개 상태</h4><button type="button" class="sp-btn" data-act="ext"${extRunning ? ' disabled' : ''}>${extRunning ? '확인 중' : '지금 확인'}</button></div>
        <p class="sp-note">${esc(extStatusText(key))}${getSettings().extStatus ? '' : '. 설정의 "외부 공개 상태도 예측에 섞기"를 켜면 자동으로 불러와요'}</p>${list.length ? `<ul class="sp-events">${list.join('')}</ul>` : ''}`;
}

function linksTab(p, now, s, key) {
    const probes = groupBy((data.probes || []).filter(x => now - x.t <= DAY), 'key').map(([k, ps]) => {
        const last = ps.at(-1);
        const ok = ps.filter(x => x.ok);
        const r = ok.length / ps.length;
        return rowHtml({
            name: esc(prettyKey(k)), value: pct(r), frac: r, cls: rateCls(r),
            facts: [`측정 ${ps.length}번`, ok.length ? `응답 ${fmtMs(median(ok.map(x => x.ms)))}` : '', last.via ? `${esc(last.via)} 프로필로 측정` : '',
                last.ok ? '' : `마지막은 ${esc(CLASS_LABEL[last.cls] || '실패')}`, last.ok ? '' : esc(last.error)],
        });
    });
    const pings = groupBy(data.pings.filter(x => now - x.t <= DAY), 'target').map(([name, ps]) => {
        const last = ps.at(-1);
        const r = ps.filter(x => x.ok).length / ps.length;
        return rowHtml({ name: esc(name), value: last.ok ? '응답' : '무응답', frac: r, cls: last.ok ? rateCls(r) : 'sp-awful', facts: [`24시간 가동률 ${pct(r)}`, `지연 ${fmtMs(median(ps.filter(x => x.ok).map(x => x.ms)))}`] });
    });
    return `${extDashHtml(key)}${relayDashHtml(p.relay, now)}
        <div class="sp-h"><h4>API 직접 측정, 최근 24시간</h4><button type="button" class="sp-btn" data-act="probe"${probeRunning ? ' disabled' : ''}>${probeRunning ? '측정 중' : '지금 측정'}</button></div>
        ${probes.length ? listHtml(probes) : emptyHtml('측정 기록이 없어요. 방금 답장을 받았다면 자동 측정은 건너뛰어요.')}
        <h4>핑, 최근 24시간</h4>${pings.length ? listHtml(pings) : emptyHtml('핑 기록이 없어요. 설정에서 핑 대상을 추가할 수 있어요.')}`;
}

/** 1.6.0 + 1.7.0: past predictions next to what happened, and which predictor did best on this connection. */
function proofTab(p, now) {
    let cal;
    const pairs = calibrationPairs(data, now);
    if (!getSettings().calibrate) cal = emptyHtml('설정에서 "지난 예측으로 스스로 보정"이 꺼져 있어요.');
    else if (pairs.length < 5) cal = emptyHtml(`예측과 실제 결과를 비교하는 중이에요. 생성이 20번쯤 쌓이면 스스로 보정해요 (지금 ${pairs.length}번).`);
    else {
        const c = p.cal || fitCalibration(pairs);
        const rows = c.bins.map(b => `<li class="sp-row"><div class="sp-row-top"><span class="sp-row-name">${Math.round(b.lo * 100)}~${Math.min(100, Math.round(b.hi * 100))}%라고 했을 때</span><b class="sp-row-val">실제 ${pct(b.real)}</b></div>
            <div class="sp-track sp-vs"><i style="width:${Math.round(b.real * 100)}%"></i><u style="left:${Math.round(b.pred * 100)}%"></u></div><div class="sp-facts"><span>${b.n}번</span><span>예측 평균 ${pct(b.pred)}</span></div></li>`);
        const state = c.n < 20 ? `비교한 기록이 ${c.n}번이라 아직 보정하지 않아요. 20번부터 시작해요.` : c.active ? '지난 결과에 맞춰 확률을 보정하고 있어요.' : '보정해도 더 정확해지지 않아서 그대로 써요.';
        cal = `${listHtml(rows)}<p class="sp-note">세로 선이 예측, 막대가 실제예요. ${state}${c.brierRaw != null ? ` 틀린 정도는 ${c.brierRaw.toFixed(3)}${c.active ? `, 보정한 뒤 ${c.brierCal.toFixed(3)}` : ''}이에요 (0이 완벽, 0.25가 동전 던지기).` : ''}</p>`;
    }
    const b = p.blend;
    const blend = !b || b.scored < 15 ? emptyHtml('기록이 15번 넘게 쌓이면 어떤 방식이 잘 맞는지 보여 드려요.')
        : `${listHtml(Object.entries(b.w).sort((x, y) => y[1] - x[1]).map(([k, w]) => rowHtml({ name: esc(BLEND_LABEL[k]), value: pct(w), frac: w, cls: 'sp-accent', facts: [`틀린 정도 ${b.loss[k].toFixed(3)}`] })))}
        <p class="sp-note">이 연결의 지난 기록 ${b.scored}번을 다시 맞혀 보고, 잘 맞힌 방식을 더 믿어요. 섞은 예측의 틀린 정도는 ${b.loss.mix.toFixed(3)}이에요.</p>`;
    return `<h4>예측과 실제 결과</h4>${cal}<h4>예측 방식별 비중</h4>${blend}
        <p class="sp-note">쌓인 기록: 생성 ${data.gens.length}개, 평가 ${data.ratings.length}개, API 측정 ${data.probes.length}개, 핑 ${data.pings.length}개</p>`;
}

function dashHtml(p) {
    const s = getSettings();
    const now = Date.now();
    const key = connKey();
    const f = p.forecast[dash.hour];
    const v = verdictOf(p);
    const head = f ? hourText(f) : v.head;
    const sub = f ? dialNote(p) : esc(v.sub);
    const verdict = (score) => { const l = labelFor(score); return ['종합', esc(l.text), l.cls]; };
    const stats = f ? (f.reply == null ? [] : [['답장이 올 확률', pct(f.reply)], ['좋은 답장일 확률', pct(f.good)], verdict(f.score), ['비슷한 시간대 기록', `${Math.round(f.neff * 10) / 10}건 분량`]])
        : [p.range && ['답장이 올 확률', `${Math.round(p.range.lo * 100)}~${Math.round(p.range.hi * 100)}%`], p.pGood != null && ['좋은 답장일 확률', pct(p.pGood)],
            p.score != null && verdict(p.score), p.score != null && ['예측 신뢰도', p.confidence]];
    const shown = dash.more ? p.reasons : p.reasons.slice(0, 3);
    const body = { hours: hoursTab, quality: qualityTab, log: logTab, links: linksTab, proof: proofTab }[dash.tab](p, now, s, key);
    return `<header class="sp-hero">
            ${dialHtml(p)}
            <div class="sp-say">
                <div class="sp-verdict" aria-live="polite"><h3>${esc(head)}</h3>${sub ? `<p>${sub}</p>` : ''}</div>
                <dl>${stats.filter(Boolean).map(([k, val, cls]) => `<div><dt>${k}</dt><dd class="${cls || ''}">${val}</dd></div>`).join('')}</dl>
                <p class="sp-conn">${esc(prettyKey(key))}</p>
            </div>
        </header>
        ${f ? '' : `<p class="sp-note sp-dialnote">${dialNote(p)}</p>`}
        <section class="sp-ask"><h4>방금 답장 어땠어요?</h4><div class="sp-rates">${rateButtonsHtml(lastRatingCat())}</div></section>
        <section><h4>이렇게 본 이유</h4><ul class="sp-reasons">${shown.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
            ${p.reasons.length > 3 ? `<button type="button" class="sp-btn" data-act="more">${dash.more ? '접기' : `${p.reasons.length - 3}개 더 보기`}</button>` : ''}</section>
        <div class="sp-tabs" role="tablist">${Object.entries(DASH_TABS).map(([id, t]) => `<button type="button" role="tab" aria-selected="${dash.tab === id}" data-act="tab:${id}">${t}</button>`).join('')}</div>
        <section class="sp-panel" role="tabpanel">${body}</section>`;
}

/** Repaints the open dashboard in place: same tab, same scroll, same focus. */
function paintDash(p = dash.p) {
    const root = document.getElementById('sp_dash');
    if (!root || !p) return;
    dash.p = p;
    const a = root.contains(document.activeElement) ? document.activeElement : null;
    const focus = a?.dataset.act ? `[data-act="${a.dataset.act}"]` : a?.dataset.focus ? `[data-focus="${a.dataset.focus}"]` : a?.dataset.cat ? `[data-cat="${a.dataset.cat}"]` : '';
    const tabsX = root.querySelector('.sp-tabs')?.scrollLeft || 0;
    root.innerHTML = dashHtml(p);
    root.querySelector('.sp-tabs').scrollLeft = tabsX;
    if (focus) root.querySelector(focus)?.focus({ preventScroll: true });
}

function onDashClick(e) {
    const act = e.target instanceof Element ? e.target.closest('[data-act]')?.dataset.act : null;
    if (!act) return;
    const [what, arg] = act.split(':');
    if (what === 'hour') dash.hour = Number(arg) === dash.hour ? -1 : Number(arg);
    else if (what === 'cell') dash.cell = arg === dash.cell ? null : arg;
    else if (what === 'tab') dash.tab = arg;
    else if (what === 'more') dash.more = !dash.more;
    else if (what === 'probe') runProbe({ manual: true });
    else if (what === 'ext') runExternal({ manual: true });
    paintDash();
}

function onDashKey(e) {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 24, ArrowUp: -24 }[e.key];
    const box = document.activeElement?.dataset.focus;
    if (!step || !box) return;
    e.preventDefault();
    if (box === 'dial') dash.hour = clamp(dash.hour + Math.sign(step), -1, 23);
    else {
        const [d, h] = dash.cell ? dash.cell.split('-').map(Number) : [0, -1];
        const n = clamp(d * 24 + h + step, 0, 167);
        dash.cell = `${Math.floor(n / 24)}-${n % 24}`;
    }
    paintDash();
}

/**
 * Fires on a real tap/click even when another script cancels the synthetic click on touch screens:
 * listens to pointerup (no drag) and click, and ignores the click that follows a handled pointerup.
 */
function bindTap(el, fn) {
    let down = null;
    let handledAt = 0;
    const fire = (e) => {
        handledAt = Date.now();
        e.stopPropagation();
        fn();
    };
    el.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: Date.now() }; }, true);
    el.addEventListener('pointerup', (e) => {
        if (!down) return;
        const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
        const quick = Date.now() - down.t < 800;
        down = null;
        if (moved < 10 && quick) fire(e);
    }, true);
    el.addEventListener('click', (e) => {
        if (Date.now() - handledAt < 700) return;
        fire(e);
    }, true);
}

let dashboardOpen = false;

async function openDashboard() {
    if (dashboardOpen) return;
    dashboardOpen = true;
    try {
        await renderDashboard();
    } catch (err) {
        console.error(LOG, 'dashboard failed', err);
        toastr.error(String(err?.message || err), 'Server Pulse');
    } finally {
        dashboardOpen = false;
    }
}

function addWandMenuItem(tries = 0) {
    if (document.getElementById('sp_wand_item')) return;
    const menu = document.getElementById('extensionsMenu');
    // The wand menu is built from a template while ST starts up; wait for it if needed
    if (!menu) {
        if (tries < 20) setTimeout(() => addWandMenuItem(tries + 1), 500);
        return;
    }
    const item = document.createElement('div');
    item.id = 'sp_wand_item';
    item.className = 'list-group-item flex-container flexGap5';
    item.innerHTML = '<div class="fa-solid fa-heart-pulse extensionsMenuExtensionButton"></div><span>서버 상태 (Server Pulse)</span>';
    item.addEventListener('click', () => openDashboard());
    menu.appendChild(item);
}

async function renderDashboard() {
    syncTone();
    dash = { tab: dash.tab, hour: -1, cell: null, more: false, p: predict(data, getSettings(), connKey(), Date.now()) };
    const root = document.createElement('div');
    root.id = 'sp_dash';
    root.innerHTML = dashHtml(dash.p);
    root.addEventListener('click', onDashClick);
    root.addEventListener('keydown', onDashKey);
    const { Popup, POPUP_TYPE } = SillyTavern.getContext();
    const popup = new Popup(root, POPUP_TYPE.TEXT, '', { wide: true, allowVerticalScrolling: true, okButton: '닫기' });
    popup.dlg?.classList.add('sp-popup');
    await popup.show();
}

// ---------------------------------------------------------------- settings panel

function createSettingsUI() {
    const s = getSettings();
    const tog = (id, label, help = '') => `<label class="sp-set" for="${id}"><span>${label}${help ? `<small>${help}</small>` : ''}</span><input id="${id}" type="checkbox" /></label>`;
    const num = (id, label, min, max, step, help = '') => `<label class="sp-set" for="${id}"><span>${label}${help ? `<small>${help}</small>` : ''}</span><input id="${id}" class="text_pole" type="number" min="${min}" max="${max}" step="${step}" /></label>`;
    const group = (title, body) => `<details class="sp-group"><summary>${title}</summary><div>${body}</div></details>`;
    const html = `
    <div id="sp_settings" class="extension_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Server Pulse (서버 상태 예측)</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <button id="sp_open" type="button" class="sp-btn sp-main">대시보드 열기</button>
                <div class="sp-pair">
                    <button id="sp_rate_now" type="button" class="sp-btn">지금 평가</button>
                    <button id="sp_probe_now" type="button" class="sp-btn">지금 측정</button>
                </div>
                ${tog('sp_enabled', '켜기')}
                ${tog('sp_badge_toggle', '화면에 상태 배지 표시')}
                <label class="sp-set" for="sp_badge_pos"><span>배지 위치<small>다른 버튼과 겹치면 바꿔 보세요. 마술봉 메뉴로도 열 수 있어요.</small></span>
                    <select id="sp_badge_pos" class="text_pole">
                        <option value="top-right">오른쪽 위</option>
                        <option value="top-left">왼쪽 위</option>
                        <option value="bottom-right">오른쪽 아래</option>
                        <option value="bottom-left">왼쪽 아래</option>
                    </select></label>
                ${group('답장 평가', `
                    ${tog('sp_mes_btn', '메시지마다 평가 단추 표시', 'AI 메시지의 연필 옆에 떠요. 다시 누르면 평가가 바뀌어요. "안 옴"은 대시보드에서 남겨요.')}
                    ${tog('sp_auto_ask', '답장이 오면 평가 창 자동으로 띄우기')}
                    <div id="sp_auto_ask_opts">
                        ${num('sp_rate_int', '자동 평가 창 간격(분)', 5, 1440, 5)}
                        ${num('sp_rate_min', '물어보기 전 최소 생성 횟수', 1, 50, 1)}
                    </div>
                    ${tog('sp_auto_broken', '망가진 답장 자동 감지', '반복, 깨진 글자, 다른 언어 섞임, 너무 짧게 끊김을 찾아요. 직접 남긴 평가가 있으면 평가가 우선이에요.')}`)}
                ${group('예측 방식', `
                    ${tog('sp_per_conn', '연결(모델)별로 따로 예측', 'Vertex AI는 리전별, NanoGPT는 프로바이더별로 따로 기록해요.')}
                    ${tog('sp_pooling', '기록이 적은 연결은 비슷한 연결 기록도 참고', '같은 모델의 다른 지역이나 같은 중계의 기록을 비슷한 만큼만 빌려 와요. 이 연결 기록이 쌓이면 줄어요.')}
                    ${tog('sp_blend', '잘 맞는 예측 방식을 골라 섞기', '여러 방식으로 지난 기록을 다시 맞혀 보고, 이 연결에서 잘 맞은 방식을 더 믿어요.')}
                    ${tog('sp_calibrate', '지난 예측으로 스스로 보정', '예측과 실제 결과가 20번 넘게 쌓이면, 더 정확해질 때만 확률을 바로잡아요.')}
                    ${tog('sp_ttft_warn', '첫 글자가 평소보다 2배 넘게 느리면 미리 경고', '서버에 요청이 밀린다는 신호라서 실패 가능성을 조금 올려요.')}
                    ${num('sp_hang', '무한 대기로 칠 시간(초)', 5, 600, 5, '이만큼 기다리다 멈추면 "답장 안 옴"이나 "중간에 끊김"으로 기록해요. 원래 느린 모델은 평소의 2배까지 기다려요.')}`)}
                ${group('API 직접 측정', `
                    ${num('sp_probe_int', '측정 간격(분, 0 = 끔)', 0, 1440, 5, '진짜 요청을 보내서 재요. 유료 API면 요금이 나가요. 그 사이 답장을 받았으면 건너뛰어요.')}
                    <label class="sp-field" for="sp_probe_profile">측정에 쓸 연결
                        <select id="sp_probe_profile" class="text_pole"></select>
                        <small>프로필의 API·모델·키로 아래 문장만 보내요. 프리셋, 캐릭터, 채팅은 안 들어가요. 결과는 측정한 프로필의 연결로 기록돼요. 지금 쓰는 연결과 다르면 비슷한 만큼만 예측에 반영해요.</small></label>
                    ${tog('sp_probe_preset', '프로필에 묶인 프리셋 설정(온도 등)도 적용')}
                    <label class="sp-field" for="sp_probe_sys">시스템 프롬프트 (비우면 기본값)
                        <textarea id="sp_probe_sys" class="text_pole" rows="2"></textarea></label>
                    <label class="sp-field" for="sp_probe_user">유저 메시지 (비우면 기본값)
                        <input id="sp_probe_user" class="text_pole" type="text" /></label>
                    ${num('sp_probe_max', '최대 응답 토큰', 1, 4096, 1, '추론 모델은 빈 답이 올 수 있어요. 측정에서는 빈 답도 응답한 것으로 쳐요.')}`)}
                ${group('외부 공개 상태', `
                    ${tog('sp_ext', '외부 공개 상태도 예측에 섞기', 'NanoGPT 프로바이더 성공률과 Google Cloud 장애 공지를 키 없이 불러와요. 못 불러와도 예측은 그대로예요.')}
                    <div id="sp_ext_opts">${num('sp_ext_int', '불러오는 간격(분)', 5, 180, 5)}</div>
                    ${tog('sp_ext_proxy', '브라우저에서 막히면 실리태번 CORS 프록시로 다시 시도', '<code>config.yaml</code>의 <code>enableCorsProxy: true</code>가 필요해요. 이걸 켜면 실리태번 서버가 아무 주소나 대신 불러 주게 돼요. 서버를 여럿이 쓰거나 비밀번호 없이 열어 뒀다면 켜지 마세요.')}
                    ${tog('sp_nano_limit', 'NanoGPT 429가 오면 내 구독 한도 때문인지 확인', '실리태번의 "잔액 보기"와 같은 요청을 보내요. 한도를 다 쓴 거면 서버 탓으로 치지 않아요.')}
                    <button id="sp_ext_now" type="button" class="sp-btn">지금 확인</button>
                    <small id="sp_ext_status"></small>`)}
                ${group('핑과 중계', `
                    ${num('sp_ping_int', '핑 간격(분, 0 = 끔)', 0, 120, 1)}
                    ${tog('sp_ping_st', '실리태번 서버도 핑')}
                    <label class="sp-field" for="sp_targets">추가 핑 대상 (한 줄에 하나, <code>이름 | 주소</code>)
                        <textarea id="sp_targets" class="text_pole" rows="3" placeholder="내 프록시 | https://example.com/"></textarea>
                        <small>주소에 API 키를 넣지 마세요. 응답이 오는지만 확인해요.</small></label>
                    ${tog('sp_relay_health', '중계(클라우드플레어 등) 상태도 확인', '비밀번호 없이 열리는 <code>/health</code>만 불러와요. 중계 비밀번호는 보내지 않아요.')}`)}
                ${group('기록 관리', `
                    <p>기록은 이 브라우저에만 저장돼요. 다른 기기로 옮기거나 지우기 전에 내보내세요.</p>
                    <div class="sp-pair">
                        <button id="sp_export" type="button" class="sp-btn">내보내기</button>
                        <button id="sp_import" type="button" class="sp-btn">가져오기</button>
                    </div>
                    <button id="sp_reset" type="button" class="sp-btn sp-danger">기록 초기화</button>
                    <input id="sp_import_file" type="file" accept=".json,application/json" hidden />
                    <p>슬래시 명령: <code>/pulse</code> 대시보드, <code>/pulse-rate 노잼</code> 평가(안옴, 캐붕, 노잼, 그럭저럭, 좋음), <code>/pulse-probe</code> 측정</p>`)}
            </div>
        </div>
    </div>`;
    document.getElementById('extensions_settings2')?.insertAdjacentHTML('beforeend', html);
    const { saveSettingsDebounced } = SillyTavern.getContext();
    const $ = id => document.getElementById(id);

    const bindCheck = (id, key, after) => {
        $(id).checked = !!s[key];
        $(id).addEventListener('change', () => { s[key] = $(id).checked; saveSettingsDebounced(); after?.(); });
    };
    const bindNum = (id, key, lo, hi) => {
        $(id).value = s[key];
        $(id).addEventListener('change', () => {
            s[key] = clamp(parseInt($(id).value) || 0, lo, hi);
            $(id).value = s[key];
            saveSettingsDebounced();
        });
    };
    bindCheck('sp_enabled', 'enabled', () => { refreshBadge(); installMesButtons(); });
    bindCheck('sp_badge_toggle', 'showBadge', refreshBadge);
    bindCheck('sp_per_conn', 'perConnection', refreshBadge);
    bindCheck('sp_auto_broken', 'autoBroken', refreshBadge);
    bindCheck('sp_pooling', 'pooling', refreshBadge);
    bindCheck('sp_calibrate', 'calibrate', refreshBadge);
    bindCheck('sp_ttft_warn', 'ttftWarn', refreshBadge);
    bindCheck('sp_blend', 'blend', refreshBadge);
    $('sp_badge_pos').value = s.badgePos || 'top-right';
    $('sp_badge_pos').addEventListener('change', () => { s.badgePos = $('sp_badge_pos').value; saveSettingsDebounced(); refreshBadge(); });
    bindCheck('sp_ping_st', 'pingSillyTavern');
    bindCheck('sp_relay_health', 'relayHealth');
    const syncExt = () => { $('sp_ext_opts').style.display = s.extStatus ? '' : 'none'; updateExtStatusLine(); };
    bindCheck('sp_ext', 'extStatus', () => { syncExt(); refreshBadge(); if (s.extStatus) runExternal(); });
    syncExt();
    bindNum('sp_ext_int', 'extIntervalMin', 5, 180);
    bindCheck('sp_ext_proxy', 'extUseProxy');
    bindCheck('sp_nano_limit', 'nanoLimitCheck');
    $('sp_ext_now').addEventListener('click', () => runExternal({ manual: true }));
    const syncAsk = () => { $('sp_auto_ask_opts').style.display = s.autoAsk ? '' : 'none'; };
    bindCheck('sp_auto_ask', 'autoAsk', syncAsk);
    syncAsk();
    bindCheck('sp_mes_btn', 'mesButton', installMesButtons);
    bindNum('sp_rate_int', 'ratingIntervalMin', 5, 1440);
    bindNum('sp_rate_min', 'ratingMinGens', 1, 50);
    bindNum('sp_hang', 'hangSeconds', 5, 600);
    bindNum('sp_ping_int', 'pingIntervalMin', 0, 120);
    bindNum('sp_probe_int', 'probeIntervalMin', 0, 1440);
    bindNum('sp_probe_max', 'probeMaxTokens', 1, 4096);
    bindCheck('sp_probe_preset', 'probeUsePreset');
    $('sp_probe_sys').placeholder = DEFAULT_PROBE_SYSTEM;
    $('sp_probe_sys').value = s.probeSystem;
    $('sp_probe_sys').addEventListener('input', () => { s.probeSystem = $('sp_probe_sys').value; saveSettingsDebounced(); });
    $('sp_probe_user').placeholder = DEFAULT_PROBE_USER;
    $('sp_probe_user').value = s.probeUser;
    $('sp_probe_user').addEventListener('input', () => { s.probeUser = $('sp_probe_user').value; saveSettingsDebounced(); });
    const sel = $('sp_probe_profile');
    fillProfileSelect(sel, s.probeProfileId);
    sel.addEventListener('focus', () => fillProfileSelect(sel, s.probeProfileId));
    sel.addEventListener('change', () => { s.probeProfileId = sel.value; saveSettingsDebounced(); });
    $('sp_probe_now').addEventListener('click', () => runProbe({ manual: true }));
    $('sp_targets').value = s.pingTargets;
    $('sp_targets').addEventListener('change', () => { s.pingTargets = $('sp_targets').value; saveSettingsDebounced(); });

    $('sp_open').addEventListener('click', openDashboard);
    $('sp_rate_now').addEventListener('click', showRatingPrompt);
    $('sp_export').addEventListener('click', () => {
        const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `server-pulse-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    });
    $('sp_import').addEventListener('click', () => $('sp_import_file').click());
    $('sp_import_file').addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const incoming = JSON.parse(await file.text());
            if (!incoming || !['gens', 'ratings', 'probes', 'pings'].some(k => Array.isArray(incoming[k]))) throw new Error('Server Pulse 기록 파일이 아니에요');
            migrateRatings(incoming.ratings);
            if (Array.isArray(incoming.gens)) repairGens({ gens: incoming.gens, ratings: incoming.ratings || [], repaired170: incoming.repaired170 });
            await rekeyProbes(incoming);
            for (const k of ['gens', 'pings', 'ratings', 'probes']) {
                if (!Array.isArray(incoming[k])) continue;
                const seen = new Set(data[k].map(x => `${x.t}|${x.key ?? x.target}`));
                data[k].push(...incoming[k].filter(x => x && Number.isFinite(x.t) && (k === 'pings' ? x.target : x.key) && (k !== 'ratings' || RATE[x.cat]) && !seen.has(`${x.t}|${x.key ?? x.target}`)));
                data[k].sort((a, b) => a.t - b.t);
            }
            saveData();
            refreshBadge();
            markRatedMessages();
            toastr.success('기록을 합쳤어요.');
        } catch (err) {
            toastr.error(`가져오기 실패: ${err.message}`);
        }
        e.target.value = '';
    });
    $('sp_reset').addEventListener('click', async () => {
        const { Popup, POPUP_RESULT } = SillyTavern.getContext();
        const ok = await Popup.show.confirm('기록 초기화', '평가·생성·API 측정·핑 기록을 모두 지울까요? 되돌릴 수 없어요.');
        if (ok !== POPUP_RESULT.AFFIRMATIVE) return;
        data = { ...emptyData(), lastPromptAt: Date.now() };
        saveData();
        refreshBadge();
        markRatedMessages();
        toastr.success('초기화했어요.');
    });
}

function fillProfileSelect(select, currentId) {
    const ctx = SillyTavern.getContext();
    let profiles = [];
    try {
        profiles = ctx.ConnectionManagerRequestService?.getSupportedProfiles?.() ?? [];
    } catch {
        profiles = []; // Connection Manager disabled
    }
    select.innerHTML = '<option value="">현재 연결로 측정 (프로필 없음)</option>'
        + profiles.map(p => `<option value="${esc(p.id)}">${esc(p.name)} (프로필)</option>`).join('');
    select.value = profiles.some(p => p.id === currentId) ? currentId : '';
}

function registerCommands() {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = SillyTavern.getContext();
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'pulse',
        callback: async () => {
            openDashboard();
            const p = predict(data, getSettings(), connKey(), Date.now());
            return p.pReply == null ? '' : String(Math.round(p.pReply * 100));
        },
        returns: 'chance (0-100) that a reply arrives now on the current connection',
        helpString: '<div>서버 상태 대시보드를 열고, 지금 답장이 올 가능성(0~100)을 반환합니다.</div>',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'pulse-probe',
        callback: async () => {
            const rec = await runProbe({ manual: true });
            return rec ? (rec.ok ? String(rec.ms) : 'fail') : '';
        },
        returns: 'probe latency in ms, or "fail"',
        helpString: '<div>API에 아주 짧은 요청을 보내 응답 시간(ms)을 재고 기록합니다.</div>',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'pulse-rate',
        callback: (_named, unnamed) => {
            const cat = addRating(String(unnamed ?? '').trim());
            if (cat) toastr.success(`${RATE[cat].emoji} ${RATE[cat].label}(으)로 기록했어요.`);
            else toastr.warning('안옴 · 캐붕 · 노잼 · 그럭저럭 · 좋음 중 하나를 넣어 주세요.');
            return cat || '';
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'how the last reply was: 안옴 (no reply), 캐붕 (broken), 노잼 (dull), 그럭저럭 (so-so), 좋음 (good)',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
                enumList: ['안옴', '캐붕', '노잼', '그럭저럭', '좋음'],
            }),
        ],
        helpString: '<div>방금 답장을 평가합니다. <code>안옴</code> · <code>캐붕</code> · <code>노잼</code> · <code>그럭저럭</code> · <code>좋음</code>. 예: <code>/pulse-rate 노잼</code></div>',
    }));
}

// ---------------------------------------------------------------- manifest hooks

/**
 * "clean" hook (SillyTavern 1.19+): called when the user picks "Clean extension data" or deletes the
 * extension with cleanup. Removes every record (stored in the browser) and this extension's settings.
 * ST saves settings and reloads the page afterwards.
 */
export async function onClean() {
    const { extensionSettings } = SillyTavern.getContext();
    cleaned = true;
    clearTimeout(saveTimer);
    delete extensionSettings[MODULE];
    try {
        localStorage.removeItem(LOST_KEY);
        await SillyTavern.libs.localforage.removeItem(STORE_KEY);
    } catch (err) {
        console.warn(LOG, 'clean failed', err);
    }
    document.getElementById('sp_badge')?.remove();
}

/** True when ST imported this module only to call a hook (e.g. "clean") while the extension is turned off. */
function loadedWhileDisabled() {
    const disabled = SillyTavern.getContext().extensionSettings?.disabledExtensions || [];
    return !!SELF_FOLDER && disabled.includes(SELF_FOLDER);
}

// ---------------------------------------------------------------- init

if (globalThis.SillyTavern?.getContext) {
    const { eventSource, event_types } = SillyTavern.getContext();
    eventSource.on(event_types.APP_READY, async () => {
        if (loadedWhileDisabled()) return;
        try {
            getSettings();
            await loadData();
            createSettingsUI();
            registerCommands();
            addWandMenuItem();
            watchToasts();
            installMesButtons();

            eventSource.on(event_types.GENERATION_STARTED, onGenStarted);
            if (event_types.GENERATE_AFTER_DATA) eventSource.on(event_types.GENERATE_AFTER_DATA, onPromptReady);
            window.addEventListener('pagehide', onPageHide);
            eventSource.on(event_types.STREAM_TOKEN_RECEIVED, onToken);
            eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
            eventSource.on(event_types.GENERATION_STOPPED, onStopped);
            eventSource.on(event_types.GENERATION_ENDED, onGenEnded);
            // Messages rendered before this extension loaded, chat switches and swipes: keep buttons and marks right
            for (const ev of [event_types.CHAT_CHANGED, event_types.CHARACTER_MESSAGE_RENDERED, event_types.MESSAGE_SWIPED, event_types.MESSAGE_UPDATED, event_types.MESSAGE_DELETED, event_types.MORE_MESSAGES_LOADED]) {
                if (ev) eventSource.on(ev, () => setTimeout(installMesButtons, 50));
            }
            for (const ev of [event_types.MAIN_API_CHANGED, event_types.CHATCOMPLETION_MODEL_CHANGED, event_types.CHATCOMPLETION_SOURCE_CHANGED, event_types.CONNECTION_PROFILE_LOADED, event_types.SETTINGS_UPDATED]) {
                if (ev) eventSource.on(ev, () => queueBadge());
            }
            // A different model or provider: fetch its public status soon (at most once a minute)
            let lastExtKey = connKey();
            for (const ev of [event_types.CHATCOMPLETION_MODEL_CHANGED, event_types.CHATCOMPLETION_SOURCE_CHANGED, event_types.CONNECTION_PROFILE_LOADED, event_types.SETTINGS_UPDATED]) {
                if (ev) eventSource.on(ev, () => setTimeout(() => {
                    const k = connKey();
                    updateExtStatusLine();
                    if (k === lastExtKey || !getSettings().enabled || !getSettings().extStatus) return;
                    lastExtKey = k;
                    if (Date.now() - data.ext.lastAt >= MIN) runExternal();
                }, 500));
            }
            // 1.5.2: switched to a relay: ask its public /health once (at most once a minute per relay)
            let lastRelayBase = currentRelay()?.base || '';
            for (const ev of [event_types.CHATCOMPLETION_SOURCE_CHANGED, event_types.CONNECTION_PROFILE_LOADED, event_types.SETTINGS_UPDATED]) {
                if (ev) eventSource.on(ev, () => setTimeout(async () => {
                    const r = currentRelay();
                    const base = r?.base || '';
                    if (base === lastRelayBase) return;
                    lastRelayBase = base;
                    if (!r || !getSettings().enabled || !getSettings().relayHealth) return;
                    if (Date.now() - (data.relays[base]?.t || 0) < MIN) return;
                    await checkRelayHealth(r);
                    saveData();
                    refreshBadge();
                }, 700));
            }
            for (const ev of [event_types.CONNECTION_PROFILE_CREATED, event_types.CONNECTION_PROFILE_DELETED, event_types.CONNECTION_PROFILE_UPDATED]) {
                if (ev) eventSource.on(ev, () => {
                    const sel = document.getElementById('sp_probe_profile');
                    if (sel) fillProfileSelect(sel, getSettings().probeProfileId);
                });
            }

            // Rating buttons live in messages, toasts and popups: one delegated handler
            document.addEventListener('click', (e) => {
                const el = e.target instanceof Element ? e.target : null;
                if (el?.closest('.sp_mes_rate')) {
                    e.stopPropagation();
                    toggleMesBar(el.closest('.sp_mes_rate'));
                    return;
                }
                if (el?.closest('.sp-mes-pick')) {
                    e.stopPropagation();
                    onMesBarPick(el.closest('.sp-mes-pick'));
                    return;
                }
                if (el?.closest('.sp-mes-x')) {
                    e.stopPropagation();
                    closeMesBars();
                    return;
                }
                const btn = e.target instanceof Element ? e.target.closest('.sp-rate-btn') : null;
                if (!btn) return;
                e.stopPropagation();
                const inToast = btn.closest('.toast');
                const cat = addRating(btn.dataset.cat, inToast ? 'prompt' : 'manual');
                if (!cat) return;
                const msg = `${RATE[cat].emoji} <b>${esc(RATE[cat].label)}</b>(으)로 기록했어요. 고마워요!`;
                if (inToast) {
                    // Confirm inside the same toast, then close it
                    const box = inToast.querySelector('.sp-prompt');
                    if (box) box.innerHTML = msg;
                    closeRatingToast(1200);
                } else {
                    toastr.success(msg, '', { escapeHtml: false });
                    btn.blur();
                }
            });

            // One timer drives pings, probes and the badge
            setInterval(() => {
                const st = getSettings();
                if (!st.enabled) return;
                if (st.pingIntervalMin > 0 && Date.now() - data.lastPingAt >= st.pingIntervalMin * MIN) runPings();
                if (st.probeIntervalMin > 0 && document.visibilityState === 'visible'
                    && Date.now() - data.lastProbeAt >= st.probeIntervalMin * MIN) runProbe();
                if (st.extStatus && document.visibilityState === 'visible'
                    && Date.now() - data.ext.lastAt >= Math.max(5, st.extIntervalMin || 15) * MIN) runExternal();
                refreshBadge();
            }, MIN);
            if (getSettings().enabled && getSettings().pingIntervalMin > 0) runPings();
            if (getSettings().enabled && getSettings().extStatus) runExternal();
            refreshBadge();
            console.log(LOG, 'ready');
        } catch (err) {
            console.error(LOG, 'init failed', err);
        }
    });
}
