/**
 * Every on-demand request:
 *  1. /img/* → eroka-img Worker (service binding); production workers.dev host → 301 to eroka.cz (only /api/health stays,
 *     the uptime monitor cannot pass Bot Fight Mode on the zone); host allow-list; staging whole host behind Access
 *  2. canonical URL in ONE 301: www → apex, duplicate slashes, lowercase, legacy WordPress paths, trailing slash and the
 *     Rank Math `redirects` table (kept in isolate memory)
 *  3. edge cache (Cache API) for public GET HTML/XML. Key = host + path + normalised listing params (filters.ts) + search
 *     term + data_version + build id. Uncached requests with parameters are rate limited (RL_SEARCH).
 *  4. security headers; HTML gets a strict CSP with a per-response nonce (HTMLRewriter adds it to every <script>);
 *     non-production hosts get X-Robots-Tag noindex.
 */
import { defineMiddleware } from 'astro:middleware';
import { authenticateAdmin } from './lib/server/access';
import { allowedHosts, getEnv, isLocal } from './lib/server/env';
import { clientIp } from './lib/server/http';
import { dataVersion } from './lib/server/versions';
import { htmlCsp, securityHeaders } from './lib/security';
import { parseFilters, toQuery } from './lib/filters';

const NO_CACHE = [/^\/go\//, /^\/api\//, /^\/wp-content\//, /^\/img\//, /^\/a\//, /^\/_astro\//];
/** Paths whose case matters (base64 image paths, hashed assets, uploads) are never lowercased. */
const KEEP_CASE = /^\/(wp-content|a|_astro|img|go)\//;
const CACHE_TTL = 600;

// the Rank Math redirect table (a few dozen rows) lives in isolate memory — a cached page never waits for D1
let redirMemo: { at: number; map: Map<string, { to_path: string; status: number }> } | null = null;
async function redirects(db: D1Database) {
  if (redirMemo && Date.now() - redirMemo.at < 600_000) return redirMemo.map;
  const rows = (await db.prepare('SELECT from_path, to_path, status FROM redirects').all<{ from_path: string; to_path: string; status: number }>()).results;
  redirMemo = { at: Date.now(), map: new Map(rows.map((r) => [r.from_path, r])) };
  return redirMemo.map;
}

const LEGACY: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [/^\/(wp-)?sitemap\.xml$/, () => '/sitemap_index.xml'],
  [/^\/kategorie-produktu\/(.+)$/, (m) => '/' + m[1]!.split('/').filter(Boolean).pop() + '/'],
  [/^\/product\/(.+)$/, (m) => '/' + m[1]!.split('/').filter(Boolean).pop() + '/'],
  [/^\/category\/(.+)$/, (m) => '/' + m[1]!.split('/').filter(Boolean).pop() + '/'],
  [/^\/brandstore\/([^/]+)\/?(.*)$/, (m) => '/znacka/' + m[1] + '/' + (m[2] ?? '')],
  // WooCommerce shop base = all products → the broadest category, not the home page (404 audit 22. 12. 2026)
  [/^\/produkt\/$/, () => '/eroticke-pomucky/'],
  [/^\/(shop|obchod|kosik|cart|checkout|pokladna|muj-ucet|my-account)\/?$/, () => '/'],
  [/^\/(feed\/)?atom\/?$/, () => '/feed/'],
  [/^\/comments\/feed\/?$/, () => '/feed/'],
  // old brand base with a diacritic (Rank Math had hundreds of these pointing at /vibratory/)
  [/^\/(?:zna%c4%8dka|znau010dka)\/(.+)$/i, (m) => '/znacka/' + m[1]],
  // feeds once put the availability text into image URLs: /<product>/in stock/
  [/^\/([^/]+)\/in(?:%20| |\+)stock\/?$/i, (m) => '/' + m[1] + '/'],
  // WooCommerce shop pagination (~19k hits a month from old crawls, often with the theme's /null)
  [/^\/produkt\/page\/\d+\/?$/, () => '/eroticke-pomucky/'],
  // WordPress feeds of single objects/archives
  [/^\/(.+)\/feed\/?$/, (m) => '/' + m[1] + '/'],
  // front page slug and the WooCommerce shop base
  [/^\/(domov|homepage)\/$/, () => '/'],
];

/** Final path after all canonicalisation steps, or null when the request is already canonical. */
async function canonicalPath(path: string, db: D1Database): Promise<{ to: string; status: number } | null> {
  let p = path.replace(/\/\/+/g, '/');
  if (/[A-Z]/.test(p) && !KEEP_CASE.test(p)) p = p.toLowerCase();
  // the old theme appended "null" to links: /<anything>/null
  if (/\/null\/?$/i.test(p)) p = p.replace(/\/null\/?$/i, '/');
  // WordPress REST/oEmbed endpoints are gone for good
  if (/^\/wp-json(\/|$)/.test(p)) return { to: '', status: 410 };
  for (const [re, to] of LEGACY) {
    const m = re.exec(p);
    if (m) { p = to(m); break; }
  }
  // trailing slash for pages (files like /sitemap_index.xml, /robots.txt, /wp-content/… keep theirs)
  if (!p.endsWith('/') && !/\.[a-z0-9]{2,5}$/i.test(p) && !p.startsWith('/api/')) p += '/';
  let status = 301;
  if (!NO_CACHE.some((r) => r.test(p)) && p !== '/') {
    try {
      const r = (await redirects(db)).get(decodeURIComponent(p).toLowerCase());
      if (r) { if (r.status === 410) return { to: '', status: 410 }; p = r.to_path; status = r.status; }
    } catch { /* a DB hiccup must not break pages */ }
  }
  return p === path ? null : { to: p, status };
}

export function cacheKey(url: URL, version: string): string {
  const f = toQuery(parseFilters(url.searchParams)).slice(1);
  const s = (url.searchParams.get('s') ?? '').trim().toLowerCase().slice(0, 100);
  const q = [f, s ? 's=' + encodeURIComponent(s) : ''].filter(Boolean).join('&');
  return `https://${url.host}/__kc/${encodeURIComponent(version)}/${__BUILD_ID__}${url.pathname}${q ? '__q/' + encodeURIComponent(q) : ''}`;
}

function nonce(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b));
}

function finish(res: Response, url: URL, extra: Record<string, string> = {}): Response {
  const env = getEnv();
  let out = new Response(res.body, res);
  if ((out.headers.get('content-type') ?? '').includes('text/html') && out.body) {
    const n = nonce();
    out = new HTMLRewriter().on('script', { element(e) { e.setAttribute('nonce', n); } }).transform(out);
    out.headers.set('Content-Security-Policy', htmlCsp(n));
  }
  for (const [k, v] of Object.entries(securityHeaders())) if (!out.headers.has(k)) out.headers.set(k, v);
  for (const [k, v] of Object.entries(extra)) out.headers.set(k, v);
  if (env.ENVIRONMENT !== 'production' || /^\/(go|api)\//.test(url.pathname)) out.headers.set('X-Robots-Tag', 'noindex, nofollow');
  return out;
}
const redirect = (to: string, status = 301) => new Response(null, { status, headers: { location: to, 'cache-control': 'public, max-age=3600' } });
const tooMany = (msg: string) => new Response(msg, { status: 429, headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '30', 'cache-control': 'no-store' } });

export const onRequest = defineMiddleware(async (ctx, next) => {
  const url = ctx.url;
  if (ctx.isPrerendered) return next();
  const env = getEnv();

  // product thumbnails → eroka-img Worker (production routes eroka.cz/img/* to it directly; this serves staging/www/local)
  if (url.pathname.startsWith('/img/')) {
    if (env.IMG) { try { return await env.IMG.fetch(ctx.request); } catch { /* local dev without the img Worker */ } }
    return new Response('Not found', { status: 404 });
  }

  const host = url.hostname.toLowerCase();
  const prod = env.ENVIRONMENT === 'production';
  // the production workers.dev mirror must not duplicate eroka.cz nor bypass the zone WAF
  if (prod && host.endsWith('.workers.dev') && url.pathname !== '/api/health') return redirect('https://eroka.cz' + url.pathname + url.search, 301);

  const hosts = allowedHosts(env);
  if (!isLocal(env) && hosts.length && !hosts.includes(host)) {
    return finish(new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } }), url);
  }

  if (env.REQUIRE_ACCESS_EVERYWHERE === '1') {
    const auth = await authenticateAdmin(ctx.request, env);
    if (!auth.ok) return finish(new Response('Přístup jen pro přihlášené.', { status: auth.status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } }), url);
  }

  const isGet = ctx.request.method === 'GET' || ctx.request.method === 'HEAD';
  if (isGet) {
    const www = prod && host === 'www.eroka.cz';
    const c = await canonicalPath(url.pathname, env.DB);
    if (c?.status === 410) return finish(new Response('Gone', { status: 410, headers: { 'cache-control': 'public, max-age=3600' } }), url);
    if (c || www) return finish(redirect((www ? 'https://eroka.cz' : '') + (c?.to ?? url.pathname) + url.search, c?.status ?? 301), url);
  }

  const cacheable = isGet && !NO_CACHE.some((r) => r.test(url.pathname)) && !ctx.request.headers.has('authorization') && env.REQUIRE_ACCESS_EVERYWHERE !== '1';
  const cache = cacheable && typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  let key: string | null = null;
  if (cache) {
    try {
      key = cacheKey(url, await dataVersion());
      const hit = await cache.match(key);
      if (hit) return finish(hit, url, { 'X-Eroka-Page-Cache': 'HIT', 'Cache-Control': 'public, max-age=0, must-revalidate' });
    } catch { key = null; }
  }

  // anything rendered from parameters (search, filters, sort) costs D1 queries → rate limit per IP on a cache miss
  if (key?.includes('__q/') && env.RL_SEARCH && !(await env.RL_SEARCH.limit({ key: clientIp(ctx.request) })).success) {
    return finish(tooMany('Příliš mnoho požadavků, zkuste to za chvíli.'), url);
  }

  const res = await next();
  const cc = res.headers.get('cache-control') ?? '';
  const ct = res.headers.get('content-type') ?? '';
  const isHtml = ct.includes('text/html');
  const isXml = ct.includes('xml');
  // HEAD responses have no body — never store them
  if (cache && key && ctx.request.method === 'GET' && res.status === 200 && (isHtml || isXml) && !res.headers.has('set-cookie') && !/private|no-store/.test(cc)) {
    const toStore = new Response(res.clone().body, res);
    toStore.headers.set('Cache-Control', `public, s-maxage=${CACHE_TTL}`);
    const put = cache.put(key, toStore).catch((e: unknown) => console.log('cache.put failed: ' + String(e)));
    if (ctx.locals.cfContext?.waitUntil) ctx.locals.cfContext.waitUntil(put); else await put;
    return finish(res, url, { 'X-Eroka-Page-Cache': 'MISS', 'Cache-Control': isXml ? 'public, max-age=3600' : 'public, max-age=0, must-revalidate' });
  }
  if (isHtml && !res.headers.has('cache-control')) return finish(res, url, { 'Cache-Control': 'public, max-age=0, must-revalidate' });
  return finish(res, url);
});
