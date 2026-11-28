/**
 * 鲸语短链 · Cloudflare Worker 前置层
 *
 * 作用：
 *   /<短码>   → 真 302 跳转（不再经过 404 页面，零闪烁、状态码正确）
 *   其它路径  → 原样转发到 GitHub Pages（整站照样能用）
 *
 * 计数：沿用 abacus 的 key（whale-links/<code>-<date>、<code>-uv），
 *      用 cookie 做「同一浏览器一天一次」的去重，不依赖 localStorage。
 */

const PAGES = 'https://chomer158.github.io/links';
const ABACUS = 'https://abacus.jasoncameron.dev';
const NS = 'whale-links';

function dayStr(d = new Date()) {
  // 固定按 Asia/Shanghai（UTC+8）算「今天」
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
}

async function getLinks() {
  const cache = caches.default;
  const key = new Request(PAGES + '/links.json?src=worker&v=1', { method: 'GET' });
  const cached = await cache.match(key);
  if (cached) return (await cached.json()).links || {};

  const res = await fetch(PAGES + '/links.json', { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!res.ok) throw new Error('links.json ' + res.status);
  const data = await res.json();
  const toCache = new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
  });
  await cache.put(key, toCache);
  return data.links || {};
}

function hasCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  return raw.split(';').some((p) => p.trim().startsWith(name + '='));
}

function setCookie(name, maxAge) {
  return `${name}=1; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export default {
  async fetch(request, env = {}, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const seg = path.split('/').filter(Boolean);

    // 只有「一段、不带点」的路径才当短码；短码不允许点
    const isCodePath = (request.method === 'GET' || request.method === 'HEAD') && seg.length === 1 && !seg[0].includes('.');

    if (isCodePath) {
      const code = seg[0];
      let links = {};
      try {
        links = await getLinks();
      } catch (e) {
        // 短码表取不到就交给 Pages 兜底
      }
      const key = Object.keys(links).find((c) => c.toLowerCase() === code.toLowerCase());

      if (key) {
        const headers = new Headers({
          Location: links[key].url,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Shortlink': key,
        });

        if (env && env.NO_COUNT === '1') {
          return new Response(null, { status: 302, headers });
        }

        const day = dayStr();
        const cookies = [];
        const hits = [];

        const dailyCookie = 'wl-' + key + '-' + day;
        if (!hasCookie(request, dailyCookie)) {
          cookies.push(setCookie(dailyCookie, 60 * 60 * 24));
          hits.push(`${ABACUS}/hit/${NS}/${key}-${day}`);
        }
        const everCookie = 'wl-ever-' + key;
        if (!hasCookie(request, everCookie)) {
          cookies.push(setCookie(everCookie, 60 * 60 * 24 * 365));
          hits.push(`${ABACUS}/hit/${NS}/${key}-uv`);
        }
        for (const c of cookies) headers.append('Set-Cookie', c);
        for (const h of hits) ctx.waitUntil(fetch(h).catch(() => {}));

        return new Response(null, { status: 302, headers });
      }
      // 不存在就落到 Pages 的兜底页（它会列出还能用的短码）
    }

    // 其它路径：代理到 GitHub Pages（PAGES 自带 /links 前缀，这里只补后半段）
    const upstream = new URL(PAGES);
    upstream.pathname = upstream.pathname.replace(/\/+$/, '') + (path === '' ? '/' : path);
    upstream.search = url.search;

    const resp = await fetch(upstream.toString(), {
      method: request.method,
      headers: request.headers,
      redirect: 'manual',
    });

    const out = new Response(resp.body, resp);
    out.headers.set('X-Proxy', 'whale-links');
    return out;
  },
};
