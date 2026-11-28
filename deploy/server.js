#!/usr/bin/env node
/**
 * linkpage —— 个人聚合主页（类 link3.cc）
 * 零依赖，只用 Node 内置模块。
 *
 *   node server.js --port 8792 --host 127.0.0.1
 *
 * 路由：
 *   GET  /                主页（服务端注入标题/简介/头像，方便分享预览）
 *   GET  /admin           可视化编辑器
 *   GET  /api/site        读配置（公开）
 *   POST /api/site        保存配置（data/config.json 里设了 token 才校验）
 *   POST /api/upload      上传头像（JSON base64，落 public/uploads/）
 *   GET  /health          健康检查
 */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(PUBLIC_DIR, 'uploads');
const SITE_FILE = path.join(DATA_DIR, 'site.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const AUTH_FILE = path.join(DATA_DIR, 'admin-auth.json');

const MAX_BODY = 30 * 1024 * 1024; // 30MB，够放 20MB 原图（base64 约 27MB）

// ---------- 参数 ----------
function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i > 0 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith('--' + name + '='));
  if (eq) return eq.slice(name.length + 3);
  return fallback;
}
const PORT = Number(arg('port', process.env.PORT || 8792));
const HOST = arg('host', process.env.HOST || '127.0.0.1');

// ---------- 默认内容 ----------
const DEFAULT_SITE = {
  title: '我的主页',
  desc: '一个链接，装下所有想分享的东西。',
  theme: 'dark',
  // 自定义后缀：设了之后主页地址是 /<slug>，根路径自动 302 过去
  slug: '',
  profile: {
    name: '你的名字',
    handle: 'yourname',
    avatar: '',
    bio: '一句话介绍自己。喜欢的东西、在做的事，写在这里就好。',
    tags: ['ACG', '数码', '日常'],
    socials: [
      { label: '哔哩哔哩', icon: '📺', url: 'https://www.bilibili.com' },
      { label: 'GitHub', icon: '🐙', url: 'https://github.com' },
      { label: '邮箱', icon: '✉️', url: 'mailto:you@example.com' }
    ]
  },
  cards: [
    {
      type: 'link',
      icon: '📺',
      title: '哔哩哔哩',
      desc: '视频、动态和收藏',
      url: 'https://www.bilibili.com'
    },
    {
      type: 'group',
      icon: '🧰',
      title: '常用工具',
      desc: '平时顺手会点开的几个',
      items: [
        { icon: '🔗', title: '短链站', desc: '本机 8791', url: 'http://127.0.0.1:8791/' },
        { icon: '🖥️', title: 'DSH 控制台', desc: '本机 50648', url: 'http://127.0.0.1:50648/' }
      ]
    },
    {
      type: 'group',
      icon: '💬',
      title: '找到我',
      desc: '想聊点什么都行',
      items: [
        { icon: '💬', title: 'QQ', desc: '', url: 'https://wpa.qq.com/msgrd?v=3&uin=10000' },
        { icon: '✉️', title: '邮箱', desc: '', url: 'mailto:you@example.com' }
      ]
    }
  ],
  footer: '用 linkpage 搭的',

  // 外观（参考 Link3「页面换肤」：背景类型、按钮形状、箭头、强调色）
  appearance: {
    accent: '#6f7bff',
    bgType: 'gradient',        // solid | gradient | image
    bgColor: '#0a0c11',
    bgColor2: '#141b2e',
    bgImage: '',
    cardStyle: 'glass',        // glass | solid
    radius: 20,                // 8–28
    arrow: true                // 单条卡片右侧的箭头
  },

  // 功能开关（参考 Link3「系统设置」）
  features: {
    search: false,             // 卡片上方的搜索框
    notice: {
      enabled: false,          // 打开页面时的提示弹窗（每次会话一次）
      text: '',
      image: ''
    }
  },

  updatedAt: null
};

// ---------- 小工具 ----------
function ensureDirSync(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
}
ensureDirSync(DATA_DIR);
ensureDirSync(UPLOAD_DIR);

// 自定义后缀：只认 a-z 0-9 - _，2–32 位，别抢系统路径
const RESERVED_SLUGS = ['api', 'admin', 'health', 'uploads', 'assets', 'static',
  'index', 'index.html', 'favicon.ico', 'site', 'user', 'home', 'public'];
function normalizeSlug(input) {
  const s = String(input == null ? '' : input).trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  return s;
}
function slugError(slug) {
  if (!slug) return ''; // 空 = 用根路径，合法
  if (!/^[a-z0-9_-]{2,32}$/.test(slug)) return '后缀只能用字母、数字、- 和 _，2–32 位';
  if (RESERVED_SLUGS.indexOf(slug) >= 0) return '「' + slug + '」是系统占用的地址，换一个';
  if (/^[-_]/.test(slug)) return '后缀不能以 - 或 _ 开头';
  return '';
}

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (_) { return {}; }
}

// ---------- 访问统计 ----------
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
let statsCache = null;
let statsDirty = false;

function readStats() {
  if (statsCache) return statsCache;
  try {
    statsCache = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
  } catch (_) {
    statsCache = { pv: {}, uv: {}, clicks: {}, ref: {}, dev: {}, updatedAt: null };
  }
  if (!statsCache.pv) statsCache.pv = {};
  if (!statsCache.uv) statsCache.uv = {};
  if (!statsCache.clicks) statsCache.clicks = {};
  if (!statsCache.ref) statsCache.ref = {};
  if (!statsCache.dev) statsCache.dev = {};
  if (!statsCache.clickSeen) statsCache.clickSeen = {};
  if (!statsCache.refType) statsCache.refType = {};
  if (!statsCache.refUrl) statsCache.refUrl = {};
  if (!statsCache.utm) statsCache.utm = {};
  if (!statsCache.app) statsCache.app = {};
  if (!statsCache.ignored) statsCache.ignored = {};
  if (!statsCache.visitLog) statsCache.visitLog = [];
  if (!statsCache.clickLog) statsCache.clickLog = [];
  return statsCache;
}

function saveStatsSoon() {
  if (statsDirty) return;
  statsDirty = true;
  setTimeout(function () {
    statsDirty = false;
    try {
      ensureDirSync(DATA_DIR);
      statsCache.updatedAt = new Date().toISOString();
      const tmp = STATS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(statsCache, null, 2), 'utf8');
      fs.renameSync(tmp, STATS_FILE);
    } catch (_) {}
  }, 500);
}

// 日期按北京时间（UTC+8）算，不跟着服务器时区走（服务器是 UTC，凌晨会差一天）
const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
function dayKey(d) {
  const t = d || new Date();
  const bj = new Date(t.getTime() + CN_OFFSET_MS);
  const p = function (n) { return n < 10 ? '0' + n : String(n); };
  return bj.getUTCFullYear() + '-' + p(bj.getUTCMonth() + 1) + '-' + p(bj.getUTCDate());
}

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '');
  if (xf) return xf.split(',')[0].trim();
  return String(req.socket && req.socket.remoteAddress || '');
}

function visitorHash(req) {
  return crypto.createHash('sha1')
    .update(clientIp(req) + '|' + String(req.headers['user-agent'] || ''))
    .digest('hex').slice(0, 12);
}

// ---------- 异常访问防护（全内存，出错就放行） ----------
const GUARD = {
  windowMs: 60 * 1000,
  maxReq: 240,          // 同一 IP 每分钟请求上限（正常打开一次页面才 2-3 个请求）
  blockMs: 10 * 60 * 1000,
  badWindowMs: 5 * 60 * 1000,
  maxBad: 30,           // 5 分钟内 30 个 404 / 扫描路径
  badBlockMs: 30 * 60 * 1000
};
const guardHits = new Map();
const guardBlocked = new Map();
const guardBad = new Map();
const pvSeen = new Map();

// 防护统计：每 IP 每天每类只算一次，写进 stats.json
const guardSeen = new Map();
function bumpGuard(kind, req) {
  try {
    const ip = clientIp(req);
    const day = dayKey();
    const key = day + '|' + kind + '|' + ip;
    if (guardSeen.has(key)) return;
    guardSeen.set(key, 1);
    if (guardSeen.size > 8000) guardSeen.clear();
    const s = readStats();
    if (!s.guard) s.guard = {};
    if (!s.guard[day]) s.guard[day] = {};
    s.guard[day][kind] = (s.guard[day][kind] || 0) + 1;
    if (!s.guardTotal) s.guardTotal = {};
    s.guardTotal[kind] = (s.guardTotal[kind] || 0) + 1;
    saveStatsSoon();
  } catch (_) {}
}

// 明显是脚本/爬虫的 UA → 403；搜索引擎 bot 也拦（这站不想被收录）
const BAD_UA = /(python-requests|python-urllib|curl\/|wget|httpie|scrapy|phantomjs|selenium|headlesschrome|go-http-client|java\/|okhttp|node-fetch|axios|libwww-perl|masscan|zgrab|nmap|sqlmap|nikto|acunetix|nuclei|dirbuster|gobuster|ffuf|wfuzz|puppeteer|playwright)/i;
const BOT_UA = /(googlebot|bingbot|baiduspider|yandexbot|duckduckbot|bytespider|360spider|sogou spider|bot\/|crawler|spider|scraper)/i;

// 只放行站内真实存在的路径，其余一律 404 并记一笔（slug 单独判断）
function pathLooksAllowed(p, slug) {
  if (p === '/' || p === '/robots.txt' || p === '/health' || p === '/favicon.ico') return true;
  if (p === '/admin' || p === '/admin/' || p === '/admin/stats' || p === '/admin/stats/') return true;
  if (p === '/admin/login' || p === '/admin/logout') return true;
  if (p === '/index.html' || p === '/moved.html') return true;
  if (p.startsWith('/api/')) return true;
  if (p.startsWith('/uploads/')) return true;
  if (slug && p.toLowerCase() === '/' + slug.toLowerCase()) return true;
  return false;
}

function guardCheck(req) {
  try {
    const ip = clientIp(req);
    const now = Date.now();
    const until = guardBlocked.get(ip);
    if (until) {
      if (until > now) { bumpGuard('ban', req); return { reason: 'blocked', retry: Math.ceil((until - now) / 1000) }; }
      guardBlocked.delete(ip);
    }
    // 浏览器一定带 UA，空的九成是脚本
    const ua = String(req.headers['user-agent'] || '');
    if (!ua.trim()) { bumpGuard('crawler', req); return { reason: 'no-ua' }; }
    if (BAD_UA.test(ua) || BOT_UA.test(ua)) { bumpGuard('crawler', req); return { reason: 'bad-ua' }; }

    let arr = guardHits.get(ip);
    if (!arr) { arr = []; guardHits.set(ip, arr); }
    arr.push(now);
    if (arr.length > 400) arr.splice(0, arr.length - 400);
    let recent = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (now - arr[i] < GUARD.windowMs) recent++; else break;
    }
    if (recent > GUARD.maxReq) {
      guardBlocked.set(ip, now + GUARD.blockMs);
      bumpGuard('ban', req);
      return { reason: 'rate', retry: Math.ceil(GUARD.blockMs / 1000) };
    }
    return null;
  } catch (_) {
    return null;
  }
}

function guardBadOnce(req) {
  try {
    const ip = clientIp(req);
    const now = Date.now();
    let arr = guardBad.get(ip);
    if (!arr) { arr = []; guardBad.set(ip, arr); }
    arr.push(now);
    if (arr.length > 200) arr.splice(0, arr.length - 200);
    let recent = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (now - arr[i] < GUARD.badWindowMs) recent++; else break;
    }
    if (recent >= GUARD.maxBad) { guardBlocked.set(ip, now + GUARD.badBlockMs); bumpGuard('ban', req); }
  } catch (_) {}
}

// 定期清内存，别让 Map 一直涨
setInterval(function () {
  try {
    const now = Date.now();
    for (const [ip, until] of guardBlocked) { if (until <= now) guardBlocked.delete(ip); }
    for (const [ip, arr] of guardHits) {
      if (!arr.length || now - arr[arr.length - 1] > 10 * 60 * 1000) guardHits.delete(ip);
    }
    for (const [ip, arr] of guardBad) {
      if (!arr.length || now - arr[arr.length - 1] > 10 * 60 * 1000) guardBad.delete(ip);
    }
    for (const [h, t] of pvSeen) { if (now - t > 10 * 60 * 1000) pvSeen.delete(h); }
  } catch (_) {}
}, 5 * 60 * 1000);

function refHost(req) {
  const r = String(req.headers.referer || req.headers.referrer || '');
  if (!r) return 'direct';
  try { return new URL(r).hostname || 'direct'; } catch (_) { return 'direct'; }
}

// 来源细分：完整 URL、类型（direct/search/social/referral/app）、utm 参数
const REF_SEARCH_RE = /(^|\.)(google|bing|baidu|yandex|duckduckgo|sogou|so|naver|yahoo|ecosia|startpage|qwant)\.[a-z.]+$/i;
const REF_SOCIAL_RE = /(^|\.)(weibo|zhihu|douyin|tiktok|twitter|x|facebook|fb|instagram|telegram|t|discord|bilibili|xiaohongshu|reddit|linkedin|youtube|threads|mastodon)\.[a-z.]+$/i;

// App 内置浏览器推断：这些 App 打开链接时常常不带 Referer，只能靠 UA 认
const APP_UA = [
  [/MicroMessenger|Weixin/i, 'wechat', '微信'],
  [/QQ\//i, 'qq', 'QQ'],
  [/Thunder|Xunlei|迅雷/i, 'thunder', '迅雷'],
  [/aweme|Douyin/i, 'douyin', '抖音'],
  [/AlipayClient/i, 'alipay', '支付宝'],
  [/Weibo/i, 'weibo', '微博'],
  [/UCBrowser/i, 'uc', 'UC浏览器'],
  [/Quark/i, 'quark', '夸克'],
  [/baiduboxapp|Baidu/i, 'baidu', '百度'],
  [/DingTalk/i, 'dingtalk', '钉钉'],
  [/Feishu|Lark/i, 'feishu', '飞书'],
  [/Telegram/i, 'telegram', 'Telegram']
];
function appFromUA(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  for (let i = 0; i < APP_UA.length; i++) {
    if (APP_UA[i][0].test(ua)) return { key: APP_UA[i][1], label: APP_UA[i][2] };
  }
  return null;
}

function refInfo(req) {
  const raw = String((req && req.headers && (req.headers.referer || req.headers.referrer)) || '');
  const app = appFromUA(req);
  if (!raw) {
    // 落地页带 utm_source / ref / from 的，优先当来源
    let us = '';
    try {
      const q = new URL(req.url, 'http://x').searchParams;
      us = String(q.get('utm_source') || q.get('ref') || q.get('from') || '').trim();
    } catch (_) {}
    if (us) return { url: 'utm:' + us.slice(0, 40), host: 'utm:' + us.slice(0, 40), type: 'referral', app: app };
    if (app) return { url: 'app:' + app.key, host: 'app:' + app.key, type: 'app', app: app };
    return { url: 'direct', host: 'direct', type: 'direct', app: null };
  }
  let u;
  try { u = new URL(raw); } catch (_) { return { url: String(raw).slice(0, 300), host: 'direct', type: 'direct', app: app }; }
  const host = u.hostname || 'direct';
  let type = 'referral';
  if (REF_SEARCH_RE.test(host)) type = 'search';
  else if (REF_SOCIAL_RE.test(host)) type = 'social';
  return { url: raw.slice(0, 300), host: host, type: type, app: app };
}

function isMobileUA(req) {
  return /mobile|android|iphone|ipad|ipod|harmonyos|micromessenger/i.test(String(req.headers['user-agent'] || ''));
}

// 浏览器一定带 Accept: text/html；脚本、探测、预览抓取大多只带 */* 或没有
function looksLikeBrowser(req) {
  try {
    const accept = String(req.headers['accept'] || '');
    if (!/text\/html/i.test(accept)) return false;
    if (!String(req.headers['user-agent'] || '').trim()) return false;
    return true;
  } catch (_) { return true; }
}

function recordVisit(req) {
  const h = visitorHash(req);
  const now = Date.now();
  const s = readStats();
  const day = dayKey();

  // 不像浏览器的访问只记「已忽略」，不占 PV/UV
  if (!looksLikeBrowser(req)) {
    if (!s.ignored) s.ignored = {};
    s.ignored[day] = (s.ignored[day] || 0) + 1;
    saveStatsSoon();
    return;
  }

  // 同一个访客 30 分钟内刷多少次都只算一次，挡掉扫描器给 PV 灌水
  const last = pvSeen.get(h);
  if (last && now - last < 30 * 60 * 1000) return;
  pvSeen.set(h, now);

  s.pv[day] = (s.pv[day] || 0) + 1;
  if (!s.uv[day]) s.uv[day] = [];
  if (s.uv[day].indexOf(h) < 0) s.uv[day].push(h);

  const ri = refInfo(req);
  if (!s.ref[day]) s.ref[day] = {};
  s.ref[day][ri.host] = (s.ref[day][ri.host] || 0) + 1;
  if (!s.refType[day]) s.refType[day] = {};
  s.refType[day][ri.type] = (s.refType[day][ri.type] || 0) + 1;
  if (ri.url !== 'direct') {
    if (!s.refUrl[day]) s.refUrl[day] = {};
    s.refUrl[day][ri.url] = (s.refUrl[day][ri.url] || 0) + 1;
  }
  if (ri.app) {
    if (!s.app[day]) s.app[day] = {};
    s.app[day][ri.app.key] = (s.app[day][ri.app.key] || 0) + 1;
  }

  // 落地页上的 utm 标记
  try {
    const q = new URL(String(req.url || '/'), 'http://x').searchParams;
    const src = q.get('utm_source') || '', med = q.get('utm_medium') || '', cam = q.get('utm_campaign') || '';
    if (src || med || cam) {
      const tag = [src || '?', med, cam].filter(Boolean).join(' / ');
      s.utm[tag] = (s.utm[tag] || 0) + 1;
    }
  } catch (_) {}

  const dev = isMobileUA(req) ? 'mobile' : 'desktop';
  if (!s.dev[day]) s.dev[day] = {};
  s.dev[day][dev] = (s.dev[day][dev] || 0) + 1;

  s.visitLog.push({
    at: new Date().toISOString(),
    ref: ri.url,
    host: ri.host,
    type: ri.type,
    dev: dev
  });
  if (s.visitLog.length > 80) s.visitLog = s.visitLog.slice(-80);
  saveStatsSoon();
}

function recordClick(key, req) {
  const k = String(key || '').slice(0, 120);
  if (!k) return;
  const s = readStats();
  const day = dayKey();
  if (!s.clickSeen) s.clickSeen = {};
  const tag = day + '|' + k;
  const seen = s.clickSeen[tag] || (s.clickSeen[tag] = {});
  // 同一个 IP 每天点同一条只算一次
  const iph = visitorHash(req || { headers: {}, socket: {} });
  if (seen[iph]) return;
  seen[iph] = 1;
  if (!s.clicks[k]) s.clicks[k] = { total: 0, days: {}, uv: [], byRef: {} };
  if (!s.clicks[k].uv) s.clicks[k].uv = [];
  if (!s.clicks[k].byRef) s.clicks[k].byRef = {};
  s.clicks[k].total += 1;
  s.clicks[k].days[day] = (s.clicks[k].days[day] || 0) + 1;
  s.clicks[k].lastAt = new Date().toISOString();
  if (s.clicks[k].uv.indexOf(iph) < 0) s.clicks[k].uv.push(iph);
  const ri = refInfo(req || { headers: {} });
  const rk = ri.host || 'direct';
  s.clicks[k].byRef[rk] = (s.clicks[k].byRef[rk] || 0) + 1;

  s.clickLog.push({
    at: new Date().toISOString(),
    key: k,
    ref: ri.url,
    host: ri.host,
    dev: isMobileUA(req || { headers: {} }) ? 'mobile' : 'desktop'
  });
  if (s.clickLog.length > 80) s.clickLog = s.clickLog.slice(-80);
  saveStatsSoon();
}

function statsSummary() {
  const s = readStats();
  const allDays = Object.keys(s.pv).sort();
  const days = allDays.slice(-14);
  let totalPv = 0, totalUv = 0;
  Object.keys(s.pv).forEach(function (d) { totalPv += s.pv[d] || 0; });
  Object.keys(s.uv).forEach(function (d) { totalUv += (s.uv[d] || []).length; });
  const today = dayKey();
  const yesterday = dayKey(new Date(Date.now() - 86400000));
  const refAll = {}, refTypeAll = {}, refUrlAll = {}, appAll = {};
  const devAll = { mobile: 0, desktop: 0 };
  allDays.forEach(function (d) {
    const r = s.ref[d] || {};
    Object.keys(r).forEach(function (k) { refAll[k] = (refAll[k] || 0) + r[k]; });
    const t = s.refType[d] || {};
    Object.keys(t).forEach(function (k) { refTypeAll[k] = (refTypeAll[k] || 0) + t[k]; });
    const u = s.refUrl[d] || {};
    Object.keys(u).forEach(function (k) { refUrlAll[k] = (refUrlAll[k] || 0) + u[k]; });
    const ap = s.app[d] || {};
    Object.keys(ap).forEach(function (k) { appAll[k] = (appAll[k] || 0) + ap[k]; });
    const dv = s.dev[d] || {};
    Object.keys(dv).forEach(function (k) { devAll[k] = (devAll[k] || 0) + dv[k]; });
  });

  const clicks = {};
  Object.keys(s.clicks || {}).forEach(function (k) {
    const c = s.clicks[k] || {};
    clicks[k] = {
      total: c.total || 0,
      days: c.days || {},
      lastAt: c.lastAt || null,
      uv: (c.uv || []).length,
      byRef: c.byRef || {}
    };
  });

  return {
    today: today,
    yesterday: yesterday,
    totalPv: totalPv,
    totalUv: totalUv,
    todayPv: s.pv[today] || 0,
    todayUv: (s.uv[today] || []).length,
    yesterdayPv: s.pv[yesterday] || 0,
    yesterdayUv: (s.uv[yesterday] || []).length,
    ignoredToday: (s.ignored && s.ignored[today]) || 0,
    trend: days.map(function (d) { return { day: d, pv: s.pv[d] || 0, uv: (s.uv[d] || []).length }; }),
    clicks: clicks,
    ref: refAll,
    refType: refTypeAll,
    refUrl: refUrlAll,
    app: appAll,
    utm: s.utm || {},
    guardToday: (s.guard && s.guard[today]) || {},
    guardTotal: s.guardTotal || {},
    dev: devAll,
    visitLog: (s.visitLog || []).slice(-40).reverse(),
    clickLog: (s.clickLog || []).slice(-40).reverse(),
    updatedAt: s.updatedAt
  };
}

// ---------- 链接连通性检测 ----------
const PRIVATE_HOST_RE = /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|0\.0\.0\.0|::1|\[::1\])$/i;

async function checkLink(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, status: 0, error: '只检测 http/https 链接', ms: 0 };
  }
  let host = '';
  try { host = new URL(url).hostname; } catch (_) {
    return { ok: false, status: 0, error: '链接格式不对', ms: 0 };
  }
  if (PRIVATE_HOST_RE.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
    return { ok: false, status: 0, error: '不检测内网地址', ms: 0 };
  }
  const t0 = Date.now();
  const once = function (method) {
    const ctrl = new AbortController();
    const tm = setTimeout(function () { ctrl.abort(); }, 8000);
    return fetch(url, {
      method: method,
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; linkpage-check/1.0)' }
    }).then(function (r) {
      clearTimeout(tm);
      try { if (r.body && r.body.cancel) r.body.cancel(); } catch (_) {}
      return r;
    }, function (e) {
      clearTimeout(tm);
      throw e;
    });
  };
  try {
    let r = await once('HEAD');
    if (r.status >= 400) r = await once('GET');
    const limited = [401, 403, 405, 412, 429].indexOf(r.status) >= 0;
    return { ok: r.status < 400 || limited, limited: limited, status: r.status, final: r.url, ms: Date.now() - t0 };
  } catch (e) {
    const msg = [
      String((e && e.message) || ''),
      String((e && e.cause && e.cause.message) || ''),
      String((e && e.code) || '')
    ].join(' ');
    let reason = 'other';
    if (/ENOTFOUND|getaddrinfo|No such host|EAI_AGAIN/i.test(msg)) reason = 'dns';
    else if (/timeout|timed out|abort/i.test(msg)) reason = 'timeout';
    else if (/ECONNREFUSED|refused/i.test(msg)) reason = 'refused';
    return { ok: false, status: 0, error: msg.trim(), reason: reason, ms: Date.now() - t0 };
  }
}

// ---------- 链接状态缓存（前台展示用） ----------
const STATUS_FILE = path.join(DATA_DIR, 'link-status.json');
let statusCache = null;

function readStatus() {
  if (statusCache) return statusCache;
  try { statusCache = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch (_) { statusCache = {}; }
  if (!statusCache || typeof statusCache !== 'object') statusCache = {};
  return statusCache;
}
function saveStatus() {
  try {
    ensureDirSync(DATA_DIR);
    const tmp = STATUS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(statusCache, null, 2), 'utf8');
    fs.renameSync(tmp, STATUS_FILE);
  } catch (_) {}
}
function collectUrls(site) {
  const out = [];
  const push = function (u) {
    const s = String(u || '').trim();
    if (/^https?:\/\//i.test(s) && out.indexOf(s) < 0) out.push(s);
  };
  (site.cards || []).forEach(function (c) {
    if (c.type !== 'group') push(c.url);
    (c.items || []).forEach(function (it) { push(it.url); });
  });
  return out;
}
async function refreshLinkStatuses() {
  try {
    const site = await readSite();
    const urls = collectUrls(site);
    const st = readStatus();
    const now = Date.now();
    let changed = false;
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i];
      const prev = st[u];
      // 10 分钟内且结果完整（可访问或已记录明确原因）就跳过；reason=other 的会重查
      if (prev && now - prev.at < 10 * 60 * 1000 && (prev.ok || (prev.reason && prev.reason !== 'other'))) continue;
      const r = await checkLink(u);
      st[u] = { ok: !!r.ok, limited: !!r.limited, status: r.status || 0, ms: r.ms || 0, reason: r.reason || '', at: Date.now() };
      changed = true;
    }
    if (changed) saveStatus();
  } catch (e) {
    console.error('[linkstatus]', e.message);
  }
}

// ---------- 鲸语图床（GitHub + jsDelivr） ----------
// 优先用配置里指定的模块；没配就按候选路径找（本机 E:\whale，服务器跟站点同目录 imagehost/）
const IMAGEHOST_DEFAULT = 'E:\\whale\\imagehost\\gh-upload.js';
function imagehostCandidates() {
  const list = [];
  const cfg = readConfig();
  if (cfg.imagehost) list.push(cfg.imagehost);
  list.push(IMAGEHOST_DEFAULT);
  list.push(path.join(ROOT, 'imagehost', 'gh-upload.js'));
  return list;
}
let imagehostMod = null;
let imagehostTried = false;
function getImageHost() {
  if (imagehostTried) return imagehostMod;
  imagehostTried = true;
  for (const modPath of imagehostCandidates()) {
    try {
      const mod = require(modPath);
      if (mod && typeof mod.putFile === 'function' && typeof mod.loadConfig === 'function') {
        imagehostMod = mod;
        console.log('[linkpage] 图床模块已加载：' + modPath);
        break;
      }
    } catch (e) {
      console.log('[linkpage] 图床模块不可用（' + modPath + '）：' + (e && e.message));
    }
  }
  return imagehostMod;
}

// 图片去重：用内容哈希当文件名，同一张图不会传两遍
function imageName(buf, ext) {
  return crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16) + '.' + ext;
}

function readSiteSync() {
  try {
    const raw = fs.readFileSync(SITE_FILE, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

async function readSite() {
  let site = readSiteSync();
  if (!site) {
    site = JSON.parse(JSON.stringify(DEFAULT_SITE));
    await writeSite(site);
    return site;
  }
  return withDefaults(site);
}

// 老文件没有新字段时补齐默认值
function withDefaults(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const s = Object.assign({}, DEFAULT_SITE, src);
  s.profile = Object.assign({}, DEFAULT_SITE.profile, src.profile || {});
  s.appearance = Object.assign({}, DEFAULT_SITE.appearance, src.appearance || {});
  s.features = Object.assign({}, DEFAULT_SITE.features, src.features || {});
  s.features.notice = Object.assign({}, DEFAULT_SITE.features.notice,
    (src.features && src.features.notice) || {});
  s.cards = Array.isArray(src.cards) ? src.cards : [];
  return s;
}

// 外观/功能里的取值兜底，别让前端拿到奇怪值
function sanitizeLook(site) {
  const a = site.appearance;
  const n = (v, min, max, def) => {
    const x = Number(v);
    if (!isFinite(x)) return def;
    return Math.min(max, Math.max(min, Math.round(x)));
  };
  if (!/^#[0-9a-f]{6}$/i.test(String(a.accent || ''))) a.accent = DEFAULT_SITE.appearance.accent;
  if (['solid', 'gradient', 'image'].indexOf(a.bgType) < 0) a.bgType = 'gradient';
  if (['glass', 'solid'].indexOf(a.cardStyle) < 0) a.cardStyle = 'glass';
  a.radius = n(a.radius, 8, 28, 20);
  a.arrow = a.arrow !== false;
  a.bgColor = /^#[0-9a-f]{6}$/i.test(String(a.bgColor || '')) ? a.bgColor : '#0a0c11';
  a.bgColor2 = /^#[0-9a-f]{6}$/i.test(String(a.bgColor2 || '')) ? a.bgColor2 : '#141b2e';
  a.bgImage = String(a.bgImage || '').slice(0, 400);
  site.features.search = site.features.search === true;
  site.features.notice.enabled = site.features.notice.enabled === true;
  site.features.notice.text = String(site.features.notice.text || '').slice(0, 500);
  site.features.notice.image = String(site.features.notice.image || '').slice(0, 400);
  if (['dark', 'light'].indexOf(site.theme) < 0) site.theme = 'dark';
  return site;
}

async function writeSite(site) {
  ensureDirSync(DATA_DIR);
  const tmp = SITE_FILE + '.tmp';
  // 去掉 BOM：PowerShell 的 Set-Content 会写 BOM，会导致 JSON.parse 失败
  await fsp.writeFile(tmp, JSON.stringify(site, null, 2), 'utf8');
  await fsp.rename(tmp, SITE_FILE);
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function send(res, code, type, body, extra) {
  const headers = Object.assign(
    {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    },
    extra || {}
  );
  res.writeHead(code, headers);
  res.end(body);
}

function sendJson(res, code, obj) {
  send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(Object.assign(new Error('bad json'), { code: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function needToken(req, res) {
  const cfg = readConfig();
  const token = (cfg.token || '').trim();
  if (!token) return true; // 没设口令 = 本机随便改
  const got =
    req.headers['x-linkpage-token'] ||
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
    '';
  if (got === token) return true;
  sendJson(res, 401, { ok: false, error: '需要口令', needToken: true });
  return false;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

async function serveFile(res, file, code) {
  try {
    const buf = await fsp.readFile(file);
    const ext = path.extname(file).toLowerCase();
    send(res, code || 200, MIME[ext] || 'application/octet-stream', buf);
    return true;
  } catch (_) {
    return false;
  }
}

// 把主页 HTML 里的占位符换成实际内容，分享出去有正确的标题和封面
function renderIndex(html, site, req) {
  const p = site.profile || {};
  const avatar = p.avatar ? (p.avatar.startsWith('http') ? p.avatar : p.avatar) : '';
  const host = req.headers.host || ('127.0.0.1:' + PORT);
  const base = 'http://' + host;
  const absAvatar = !avatar
    ? ''
    : avatar.startsWith('http')
      ? esc(avatar)
      : esc(base + (avatar.startsWith('/') ? '' : '/') + avatar);
  const title = esc(site.title || (p.name ? p.name + ' 的主页' : '我的主页'));
  const desc = esc(site.desc || p.bio || '');
  const slug = normalizeSlug(site.slug);
  const pageUrl = base + '/' + (slug ? slug : '');
  return html
    .replace(/\{\{TITLE\}\}/g, title)
    .replace(/\{\{DESC\}\}/g, desc)
    .replace(/\{\{AVATAR\}\}/g, absAvatar)
    .replace(/\{\{URL\}\}/g, esc(pageUrl));
}

async function sendHome(req, res) {
  const file = path.join(PUBLIC_DIR, 'index.html');
  let html;
  try {
    html = await fsp.readFile(file, 'utf8');
  } catch (_) {
    return send(res, 500, 'text/plain; charset=utf-8', '缺少 public/index.html');
  }
  const site = await readSite();
  try { recordVisit(req); } catch (_) {}
  const out = renderIndex(html, site, req).replace('</body>',
    '<a href="/__hp" style="position:absolute;left:-9999px;top:-9999px;width:1px;height:1px;overflow:hidden" aria-hidden="true" tabindex="-1" rel="nofollow">.</a></body>');
  return send(res, 200, 'text/html; charset=utf-8', out);
}

// 管理页保护：data/admin-auth.json 里配了 {user, pass} 就要求登录
// 没配这个文件 = 不拦（老行为）
// 登录方式：优先 cookie 会话（手机内置浏览器不弹 Basic 框，所以要有真登录页）；
// 其次 HTTP Basic（老的弹框方式，留着兼容桌面浏览器）
const adminSessions = new Map();
const ADMIN_COOKIE = 'lp_admin';
const ADMIN_MAX_AGE = 7 * 24 * 3600 * 1000;

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  const parts = raw.split(';');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    const j = p.indexOf('=');
    if (j > 0 && p.slice(0, j) === name) return decodeURIComponent(p.slice(j + 1));
  }
  return '';
}
function adminSessionValid(req) {
  const t = readCookie(req, ADMIN_COOKIE);
  if (!t) return false;
  const exp = adminSessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { adminSessions.delete(t); return false; }
  return true;
}
function newAdminSession() {
  const t = crypto.randomBytes(24).toString('hex');
  adminSessions.set(t, Date.now() + ADMIN_MAX_AGE);
  return t;
}
function safeNext(n) {
  const s = String(n || '');
  return (s.charAt(0) === '/' && s.charAt(1) !== '/') ? s : '/admin';
}

function loginPageHtml(next, error) {
  const err = error ? '<p class="err">' + esc(error) + '</p>' : '';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>登录 · 幻想乐园</title><style>' +
    '*{box-sizing:border-box}' +
    'body{margin:0;background:#f3f4f8;color:#171a22;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}' +
    '.card{background:#fff;border:1px solid #e4e7ef;border-radius:16px;padding:26px 22px;width:100%;max-width:340px;box-shadow:0 20px 50px -30px rgba(20,30,60,.35)}' +
    'h1{font-size:18px;margin:0 0 4px;display:flex;align-items:center;gap:8px}' +
    'h1 i{width:9px;height:9px;border-radius:50%;background:linear-gradient(135deg,#5b6cff,#3cc8e6)}' +
    '.sub{color:#6b7385;font-size:12.5px;margin:0 0 18px}' +
    'label{display:block;font-size:12.5px;color:#6b7385;margin-bottom:12px}' +
    'input{display:block;width:100%;margin-top:6px;font-size:16px;padding:11px 12px;border:1px solid #e4e7ef;border-radius:10px;background:#fbfcfe;outline:none}' +
    'input:focus{border-color:#5b6cff;background:#fff}' +
    'button{width:100%;margin-top:6px;padding:12px;font-size:15px;font-weight:600;color:#fff;background:linear-gradient(135deg,#5b6cff,#7c6cff);border:0;border-radius:10px;cursor:pointer}' +
    '.err{color:#e05561;font-size:12.5px;margin:12px 0 0}' +
    '</style></head><body><div class="card"><h1><i></i>幻想乐园</h1>' +
    '<p class="sub">管理后台 · 请输入账号密码</p>' +
    '<form method="post" action="/admin/login">' +
    '<input type="hidden" name="next" value="' + esc(next) + '">' +
    '<label>账号<input name="user" autocomplete="username" autocapitalize="off" required></label>' +
    '<label>密码<input name="pass" type="password" autocomplete="current-password" required></label>' +
    '<button type="submit">登录</button></form>' + err + '</div></body></html>';
}

async function checkAdminAuth(req, res, next) {
  let cfg = null;
  try {
    cfg = JSON.parse(await fsp.readFile(AUTH_FILE, 'utf8'));
  } catch (_) {
    return true;
  }
  if (!cfg || !cfg.user || !cfg.pass) return true;

  if (adminSessionValid(req)) return true;

  const h = String(req.headers.authorization || '');
  if (h.slice(0, 6).toLowerCase() === 'basic ') {
    try {
      const raw = Buffer.from(h.slice(6), 'base64').toString('utf8');
      const i = raw.indexOf(':');
      if (i > 0 && raw.slice(0, i) === cfg.user && raw.slice(i + 1) === cfg.pass) return true;
    } catch (_) { /* fallthrough */ }
  }

  // API 仍回 401（前端 fetch 能识别）；页面请求给真登录页
  const pathOnly = String(req.url || '').split('?')[0];
  if (pathOnly.indexOf('/api/') === 0) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="linkpage-admin", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end('需要登录');
    return false;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(loginPageHtml(safeNext(next), ''));
  return false;
}

// ---------- 路由 ----------
// 迅雷服务器的预抓：带迅雷标识、又不像浏览器渲染（没有 Mozilla/Chrome 类 UA 或不要 HTML）
function isXunleiCrawler(req) {
  const ua = String(req.headers['user-agent'] || '');
  if (!/thunder|xunlei|迅雷|\bxl\b/i.test(ua)) return false;
  const browserish = /mozilla|chrome|chromium|safari|webkit|edg\/|firefox/i.test(ua);
  const wantsHtml = /text\/html/i.test(String(req.headers.accept || ''));
  return !(browserish && wantsHtml);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = decodeURIComponent(url.pathname);

  // 安全响应头（参考 helmet 的默认组合，但不加会拖速度的项）
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
  if (/https/i.test(String(req.headers['x-forwarded-proto'] || ''))) {
    res.setHeader('Strict-Transport-Security', 'max-age=86400');
  }

  // 异常访问防护：空/脚本 UA、高频、非站内路径
  const g = guardCheck(req);
  if (g) {
    if (g.reason === 'no-ua' || g.reason === 'bad-ua') {
      guardBadOnce(req);
      return send(res, 403, 'text/plain; charset=utf-8', 'forbidden');
    }
    return send(res, 429, 'text/plain; charset=utf-8', 'too many requests', {
      'Retry-After': String(g.retry || 600)
    });
  }

  // 蜜罐：页面里藏了一条看不见的链接，正常人不会点，顺着抓的爬虫一碰就封
  if (pathname === '/__hp' || pathname === '/__hp/') {
    guardBlocked.set(clientIp(req), Date.now() + 12 * 60 * 60 * 1000);
    guardBadOnce(req);
    bumpGuard('ban', req);
    console.log('[linkpage] 蜜罐命中 ' + clientIp(req));
    return send(res, 404, 'text/plain; charset=utf-8', '404');
  }

  let siteCfg = null;
  let slug = '';
  try {
    siteCfg = await readSite();
    slug = normalizeSlug(siteCfg.slug);
  } catch (_) {}

  if (!pathLooksAllowed(pathname, slug)) {
    guardBadOnce(req);
    bumpGuard('attack', req);
    return send(res, 404, 'text/plain; charset=utf-8', '404');
  }

  // 挡迅雷服务器的预抓（只挡抓取，不挡迅雷里正常点开）
  if ((req.method === 'GET' || req.method === 'HEAD') && isXunleiCrawler(req)) {
    bumpGuard('crawler', req);
    console.log('[linkpage] 拦下迅雷预抓：' + String(req.headers['user-agent'] || '').slice(0, 80));
    return send(res, 403, 'text/plain; charset=utf-8', 'forbidden');
  }

  // robots：不欢迎爬虫
  if (pathname === '/robots.txt') {
    return send(res, 200, 'text/plain; charset=utf-8', 'User-agent: *\nDisallow: /\n');
  }

  // 登录 / 登出（这两个入口本身不需要已登录）
  if (pathname === '/admin/login') {
    if (req.method === 'POST') {
      let body = '';
      try {
        body = await new Promise(function (resolve, reject) {
          const chunks = [];
          let size = 0;
          req.on('data', function (c) {
            size += c.length;
            if (size > 64 * 1024) { reject(new Error('too large')); req.destroy(); return; }
            chunks.push(c);
          });
          req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
          req.on('error', reject);
        });
      } catch (_) { body = ''; }
      const q = new URLSearchParams(body);
      const user = String(q.get('user') || '');
      const pass = String(q.get('pass') || '');
      const next = safeNext(q.get('next'));
      let cfg = null;
      try { cfg = JSON.parse(await fsp.readFile(AUTH_FILE, 'utf8')); } catch (_) {}
      if (cfg && cfg.user && cfg.pass && user === cfg.user && pass === cfg.pass) {
        const t = newAdminSession();
        return send(res, 302, 'text/plain; charset=utf-8', '', {
          Location: next,
          'Set-Cookie': ADMIN_COOKIE + '=' + t + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(ADMIN_MAX_AGE / 1000)
        });
      }
      return send(res, 401, 'text/html; charset=utf-8', loginPageHtml(next, '账号或密码不对'), { 'Cache-Control': 'no-store' });
    }
    return send(res, 302, 'text/plain; charset=utf-8', '', { Location: '/admin' });
  }
  if (pathname === '/admin/logout') {
    return send(res, 302, 'text/plain; charset=utf-8', '', {
      Location: '/admin',
      'Set-Cookie': ADMIN_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'
    });
  }

  // 管理页要登录；API 里公开的只有 /api/site 的 GET、/api/track、/api/linkstatus
  let needAuth = pathname === '/admin' || pathname.startsWith('/admin/');
  if (!needAuth && pathname.startsWith('/api/')) {
    if (pathname === '/api/site') needAuth = req.method !== 'GET';
    else if (pathname === '/api/track' || pathname === '/api/linkstatus') needAuth = false;
    else needAuth = true;
  }
  if (needAuth) {
    if (!(await checkAdminAuth(req, res, pathname + (url.search || '')))) return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Linkpage-Token,Authorization'
    });
    return res.end();
  }

  // 首页：设了自定义后缀就 /slug，根路径 302 过去
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pathname === '/index.html') {
      return send(res, 302, 'text/plain; charset=utf-8', '', { Location: '/' + (slug || '') });
    }
    if (slug && pathname === '/') {
      return send(res, 302, 'text/plain; charset=utf-8', '', { Location: '/' + slug });
    }
    if (pathname === '/' || (slug && pathname.toLowerCase() === '/' + slug)) {
      return sendHome(req, res);
    }
  }

  // 编辑器
  if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
    if (await serveFile(res, path.join(PUBLIC_DIR, 'admin.html'))) return;
    return send(res, 404, 'text/plain; charset=utf-8', 'not found');
  }

  // 数据分析页
  if (req.method === 'GET' && (pathname === '/admin/stats' || pathname === '/admin/stats/')) {
    if (await serveFile(res, path.join(PUBLIC_DIR, 'stats.html'))) return;
    return send(res, 404, 'text/plain; charset=utf-8', 'not found');
  }

  // 埋点：前台报链接点击
  if (pathname === '/api/track' && req.method === 'POST') {
    let body = null;
    try { body = await readBody(req); } catch (_) {}
    if (body && body.type === 'click') recordClick(body.key, req);
    return sendJson(res, 200, { ok: true });
  }

  // 统计数据（管理页用）
  if (pathname === '/api/stats' && req.method === 'GET') {
    return sendJson(res, 200, statsSummary());
  }

  // 清空统计（数据脏了想重新开始）
  if (pathname === '/api/stats/reset' && req.method === 'POST') {
    const s = readStats();
    s.pv = {}; s.uv = {}; s.clicks = {}; s.clickSeen = {};
    s.ref = {}; s.refType = {}; s.refUrl = {}; s.utm = {}; s.app = {};
    s.dev = {}; s.visitLog = []; s.clickLog = []; s.ignored = {};
    saveStatsSoon();
    return sendJson(res, 200, { ok: true });
  }

  // 前台用：缓存的链接状态
  if (pathname === '/api/linkstatus' && req.method === 'GET') {
    return sendJson(res, 200, readStatus());
  }

  // 链接连通性检测（管理页用，结果同步进缓存）
  if (pathname === '/api/linkcheck' && req.method === 'POST') {
    let body = null;
    try { body = await readBody(req); } catch (_) {}
    const targetUrl = String((body && body.url) || '').trim();
    const r = await checkLink(targetUrl);
    if (/^https?:\/\//i.test(targetUrl)) {
      const st = readStatus();
      st[targetUrl] = { ok: !!r.ok, limited: !!r.limited, status: r.status || 0, ms: r.ms || 0, reason: r.reason || '', at: Date.now() };
      saveStatus();
    }
    return sendJson(res, 200, r);
  }

  // 配置
  if (pathname === '/api/site') {
    if (req.method === 'GET') {
      return sendJson(res, 200, await readSite());
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      if (!needToken(req, res)) return;
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return sendJson(res, e.code || 400, { ok: false, error: e.message });
      }
      if (!body || typeof body !== 'object') {
        return sendJson(res, 400, { ok: false, error: '内容要是 JSON 对象' });
      }
      const slug = normalizeSlug(body.slug);
      const bad = slugError(slug);
      if (bad) return sendJson(res, 400, { ok: false, error: bad, field: 'slug' });
      const site = sanitizeLook(withDefaults(Object.assign({}, body, {
        slug,
        updatedAt: new Date().toISOString()
      })));
      await writeSite(site);
      return sendJson(res, 200, { ok: true, site });
    }
    return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  }

  // 上传图片：先走鲸语图床（GitHub + jsDelivr），失败再存本地
  if (pathname === '/api/upload' && req.method === 'POST') {
    if (!needToken(req, res)) return;
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, e.code || 400, { ok: false, error: e.message });
    }
    const dataUrl = String(body.data || '');
    const m = /^data:(image\/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
    if (!m) return sendJson(res, 400, { ok: false, error: '只认 png/jpeg/webp/gif 的图片' });
    const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
    const buf = Buffer.from(m[3].replace(/\s+/g, ''), 'base64');
    if (buf.length > 20 * 1024 * 1024) {
      return sendJson(res, 413, { ok: false, error: '图太大了（上限 20MB）' });
    }

    const name = imageName(buf, ext);

    // ① 图床
    const host = getImageHost();
    if (host) {
      try {
        const hcfg = host.loadConfig();
        const res1 = await host.putFile(hcfg, buf, name);
        return sendJson(res, 200, {
          ok: true,
          via: 'github',
          url: res1.url,
          alt: typeof host.cdnAltUrls === 'function' ? host.cdnAltUrls(hcfg, res1.rel) : [],
          name
        });
      } catch (e) {
        console.log('[linkpage] 图床上传失败，改存本地：' + (e && e.message));
      }
    }

    // ② 本地兜底
    ensureDirSync(UPLOAD_DIR);
    await fsp.writeFile(path.join(UPLOAD_DIR, name), buf);
    return sendJson(res, 200, { ok: true, via: 'local', url: '/uploads/' + name, name });
  }

  // 图片通道状态（管理页显示用）
  if (pathname === '/api/upload/status' && req.method === 'GET') {
    const host = getImageHost();
    let info = { via: 'local' };
    if (host) {
      try {
        const c = host.loadConfig();
        info = { via: 'github', user: c.user, repo: c.repo, branch: c.branch };
      } catch (e) {
        info = { via: 'local', note: String(e.message || e).slice(0, 120) };
      }
    }
    return sendJson(res, 200, { ok: true, ...info });
  }

  if (pathname === '/health') {
    const site = readSiteSync();
    return sendJson(res, 200, {
      ok: true,
      cards: site && site.cards ? site.cards.length : 0,
      updatedAt: site ? site.updatedAt : null
    });
  }

  // 静态文件（只放行 public 下的）
  if (req.method === 'GET' || req.method === 'HEAD') {
    const rel = pathname.replace(/^\/+/, '');
    const target = path.resolve(PUBLIC_DIR, rel);
    if (target.startsWith(PUBLIC_DIR + path.sep) && !rel.includes('..')) {
      if (await serveFile(res, target)) return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
  }

  // 找不到的页面：不再给人看光秃秃的 404，换成「网址已换」兜底页
  if (pathname.startsWith('/api/')) {
    return sendJson(res, 404, { ok: false, error: 'not found' });
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const movedFile = path.join(PUBLIC_DIR, 'moved.html');
    try {
      if (fs.existsSync(movedFile)) {
        return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(movedFile, 'utf8'));
      }
    } catch (_) {}
  }

  guardBadOnce(req);
  return send(res, 404, 'text/plain; charset=utf-8', '404');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('[linkpage]', e);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'server error' });
  });
});

// 同一 IP 并发连接上限（浏览器最多 6-8 个，扫描器会开几百）
const connCount = new Map();
server.on('connection', function (socket) {
  try {
    const ip = String(socket.remoteAddress || 'unknown');
    const n = (connCount.get(ip) || 0) + 1;
    connCount.set(ip, n);
    if (n > 40) socket.destroy();
    socket.on('close', function () {
      const m = (connCount.get(ip) || 1) - 1;
      if (m <= 0) connCount.delete(ip); else connCount.set(ip, m);
    });
  } catch (_) {}
});

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}/`;
  console.log(`[linkpage] ${url}  编辑器 ${url}admin`);
  // 链接自动检测已关闭：前台改由浏览器本机实测，管理页「检测」按钮仍可实时查
});

process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});
