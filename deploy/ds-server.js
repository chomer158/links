// 黑白短剧库 · 服务端（点赞 / 评论 / 后台）
// 端口 8793，只监听 127.0.0.1，公网经 Caddy 的 /ds/* 反代进来。
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.DS_PORT || 8794);
const DATA_FILE = path.join(__dirname, "data.json");
const CONFIG_FILE = path.join(__dirname, "config.json");
const STATS_FILE = path.join(__dirname, "stats.json");
const ADMIN_FILE = path.join(__dirname, "admin.json");
const MAX_COMMENT = 500;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.writeFileSync(file, JSON.stringify(value), "utf8");
  } catch (e) {
    console.error("write " + file + " failed: " + e.message);
  }
}

const DEFAULT_CONFIG = {
  notice: "",
  defaultSource: "",
  hiddenSources: [],
  minVersion: "",
  latestVersion: "",
  updateUrl: "",
  commentsOpen: true,
  likesIndependently: true,
  forceUpdate: false,
};

const store = readJson(DATA_FILE, { likes: {}, comments: {} });
if (!store.likes) store.likes = {};
if (!store.comments) store.comments = {};

let config = Object.assign({}, DEFAULT_CONFIG, readJson(CONFIG_FILE, {}));
let stats = readJson(STATS_FILE, { days: {}, versions: {}, devices: [] });
if (!stats.days) stats.days = {};
if (!stats.versions) stats.versions = {};
if (!stats.devices) stats.devices = [];
if (!stats.deviceFirst) stats.deviceFirst = {};
if (!stats.deviceLast) stats.deviceLast = {};
if (!stats.lastActiveDay) stats.lastActiveDay = {};
// 老数据迁移：已经在册的设备不算「今天新增」，活跃从明天开始计
(function migrateStats() {
  const day = today();
  for (const id of stats.devices) {
    if (stats.deviceFirst[id] === undefined) stats.deviceFirst[id] = 0;
    if (stats.lastActiveDay[id] === undefined) stats.lastActiveDay[id] = day;
  }
})();

// 广告：广告商 + 广告位（目前只有首页轮播）+ 广告素材
const ADS_FILE = path.join(__dirname, "ads.json");
let ads = readJson(ADS_FILE, { advertisers: [], ads: [] });
if (!Array.isArray(ads.advertisers)) ads.advertisers = [];
if (!Array.isArray(ads.ads)) ads.ads = [];
function saveAds() {
  writeJson(ADS_FILE, ads);
}
function adActive(a) {
  const now = Date.now();
  return a && a.enabled !== false &&
    (!a.startAt || Number(a.startAt) <= now) &&
    (!a.endAt || Number(a.endAt) >= now);
}

/* ===================== 站源（自动生成模块） ===================== */
// 后台粘一个短剧站首页 → 探测苹果CMS接口 → 生成 JS 模块 zip → App 启动时自动安装。
// App 读 GET /ds/sources，拿 enabled 的模块 zip 地址；关闭的源会被 App 自动停用。
const SOURCES_FILE = path.join(__dirname, "sources.json");
const MODULE_TEMPLATE_FILE = path.join(__dirname, "maccms-template.js");
const PUBLIC_BASE = "https://f.huajijiang.app";
const SOURCE_KINDS = { maccms: "苹果CMS" };

let sourcesStore = readJson(SOURCES_FILE, { format: 1, sources: [] });
if (!Array.isArray(sourcesStore.sources)) sourcesStore.sources = [];
let sourcesTimer = null;
function saveSources() {
  if (sourcesTimer) return;
  sourcesTimer = setTimeout(() => {
    sourcesTimer = null;
    writeJson(SOURCES_FILE, sourcesStore);
  }, 200);
}
function saveSourcesNow() {
  if (sourcesTimer) { clearTimeout(sourcesTimer); sourcesTimer = null; }
  writeJson(SOURCES_FILE, sourcesStore);
}
function findSource(id) {
  return sourcesStore.sources.filter((s) => s.id === id)[0] || null;
}

// 内置站源只做「启用 / 关闭」，代码在 App 里，后台改不了它的抓取地址。
const BUILTIN_SOURCES = [
  ["hongguo", "红果"],
  ["huangguobang", "黄果短剧"],
  ["huangguowang", "黄果短剧官网"],
  ["huangguo-video", "黄果视频"],
  ["huangguoai", "黄果 AI"],
  ["huangdoushuang", "黄豆爽"],
  ["duanjuapi", "短剧合集"],
  ["agedm", "AGE动漫"],
  ["heitao", "黑桃"],
  ["huangju", "剧果"],
  ["jinguoduanju", "禁果短剧"],
];
if (!sourcesStore.builtinSeeded) {
  for (const [id, name] of BUILTIN_SOURCES) {
    if (findSource(id)) continue;
    sourcesStore.sources.push({
      id: id,
      name: name,
      builtin: true,
      enabled: true,
      kind: "builtin",
      baseUrl: "",
      apiUrl: "",
      status: "builtin",
      error: "",
      revision: 1,
      createdAt: Date.now(),
    });
  }
  sourcesStore.builtinSeeded = true;
  sourcesStore.updatedAt = Date.now();
  saveSourcesNow();
}

async function isPublicHost(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  let address = host;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && host.indexOf(":") < 0) {
    try {
      const looked = await require("dns").promises.lookup(host, { all: false });
      address = looked.address;
    } catch (e) {
      return true; // DNS 失败就交给请求自己报错
    }
  }
  if (address.indexOf(":") >= 0) {
    const v = address.toLowerCase();
    return !(v === "::1" || v.startsWith("fe80") || v.startsWith("fc") || v.startsWith("fd"));
  }
  const parts = address.split(".").map((n) => parseInt(n, 10) || 0);
  if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return false;
  if (parts[0] === 169 && parts[1] === 254) return false;
  if (parts[0] === 192 && parts[1] === 168) return false;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
  return true;
}

async function httpGetText(rawUrl, opts) {
  opts = opts || {};
  let target;
  try {
    target = new URL(rawUrl);
  } catch (e) {
    return { ok: false, error: "网址格式不对" };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { ok: false, error: "只支持 http/https" };
  }
  if (!(await isPublicHost(target.hostname))) {
    return { ok: false, error: "不允许访问内网地址" };
  }
  const lib = target.protocol === "https:" ? https : http;
  return await new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = lib.get(
      target,
      {
        headers: Object.assign(
          {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
            Accept: "application/json, text/html, */*",
            "Accept-Language": "zh-CN,zh;q=0.9",
          },
          opts.headers || {}
        ),
        timeout: opts.timeout || 12000,
      },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          (opts.redirects === undefined || opts.redirects > 0)
        ) {
          res.resume();
          const next = new URL(res.headers.location, target).toString();
          httpGetText(next, {
            timeout: opts.timeout,
            headers: opts.headers,
            redirects: (opts.redirects === undefined ? 3 : opts.redirects) - 1,
          }).then(done);
          return;
        }
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size <= 12 * 1024 * 1024) chunks.push(chunk);
        });
        res.on("end", () =>
          done({
            ok: true,
            status: res.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
            url: target.toString(),
          })
        );
        res.on("error", (err) => done({ ok: false, error: err.message }));
      }
    );
    req.on("timeout", () => {
      req.destroy();
      done({ ok: false, error: "请求超时" });
    });
    req.on("error", (err) => done({ ok: false, error: err.message }));
  });
}

function decodeEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d{1,6});/g, (m, code) => {
      const n = parseInt(code, 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    });
}

function hostOf(rawUrl) {
  try {
    return new URL(rawUrl).host;
  } catch (e) {
    return "";
  }
}

function normalizeSiteInput(raw) {
  let text = String(raw || "").trim();
  if (text === "") return null;
  if (!/^https?:\/\//i.test(text)) text = "https://" + text;
  let parsed;
  try {
    parsed = new URL(text);
  } catch (e) {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return { origin: parsed.origin, pathname: parsed.pathname || "/" };
}

async function probeApi(apiUrl, query) {
  const joiner = apiUrl.indexOf("?") >= 0 ? "&" : "?";
  const result = await httpGetText(apiUrl + joiner + query, { timeout: 12000 });
  if (!result.ok) return { ok: false, error: result.error };
  if (result.status < 200 || result.status >= 400) {
    return { ok: false, error: "HTTP " + result.status };
  }
  const body = String(result.body || "");
  const start = body.indexOf("{");
  if (start < 0) return { ok: false, error: "返回的不是 JSON" };
  let data;
  try {
    data = JSON.parse(body.slice(start));
  } catch (e) {
    return { ok: false, error: "JSON 解析失败" };
  }
  if (!data || !Array.isArray(data.list)) {
    return { ok: false, error: "没有 list 数据" };
  }
  return { ok: true, data: data, finalUrl: result.url };
}

async function siteTitle(origin) {
  const result = await httpGetText(origin + "/", { timeout: 10000 });
  if (!result.ok) return "";
  const match = String(result.body || "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? decodeEntities(match[1]).replace(/\s+/g, " ").trim().slice(0, 40) : "";
}

// 只探测苹果CMS（v10）的 /api.php/provide/vod/ JSON 接口。
async function probeSite(raw) {
  const site = normalizeSiteInput(raw);
  if (!site) return { ok: false, error: "网址格式不对，贴 https:// 开头的站点首页" };
  const origin = site.origin;
  const candidates = [];
  if (/\/api\.php\/provide\/vod\//i.test(site.pathname)) {
    candidates.push(origin + site.pathname.replace(/\/?$/, "/"));
  } else {
    const dir = site.pathname.replace(/\/[^/]*$/, "/");
    if (dir && dir !== "/") candidates.push(origin + dir.replace(/\/?$/, "/") + "api.php/provide/vod/");
    candidates.push(origin + "/api.php/provide/vod/");
    candidates.push(origin + "/api.php/provide/vod/at/json/");
  }
  const failures = [];
  for (const apiUrl of candidates) {
    const list = await probeApi(apiUrl, "ac=list&pg=1");
    if (!list.ok) {
      failures.push(apiUrl + " " + list.error);
      continue;
    }
    const rows = list.data.list || [];
    const row = rows[0] || {};
    const title = (await siteTitle(origin)) || String(row.type_name || "").trim() || hostOf(origin);
    return {
      ok: true,
      seed: {
        baseUrl: origin,
        apiUrl: apiUrl,
        kind: "maccms",
        name: title,
        total: parseInt(list.data.total, 10) || 0,
        sample: String(row.vod_name || "").trim(),
        host: hostOf(origin),
      },
    };
  }
  return {
    ok: false,
    error: "没识别出苹果CMS接口（这个站可能不是苹果CMS/海洋CMS，或接口被关闭）",
    detail: failures.slice(0, 2),
  };
}

function newSourceId() {
  for (let i = 0; i < 40; i++) {
    const id = "w" + crypto.randomBytes(4).toString("hex");
    if (!findSource(id)) return id;
  }
  return "w" + Date.now().toString(36);
}

function sourceVersion(source) {
  return "1.0." + Math.max(1, parseInt(source.revision, 10) || 1);
}

function moduleText(source) {
  let template;
  try {
    template = fs.readFileSync(MODULE_TEMPLATE_FILE, "utf8");
  } catch (e) {
    throw new Error("模块模板 maccms-template.js 缺失");
  }
  const escape = (value) => JSON.stringify(String(value || "")).slice(1, -1);
  const apiUrl = String(source.apiUrl || "").replace(/\/?$/, "/");
  return template
    .split("__API_URL__").join(escape(apiUrl))
    .split("__SITE_URL__").join(escape(source.baseUrl))
    .split("__SOURCE_NAME__").join(escape(source.name));
}

function moduleManifest(source) {
  const host = hostOf(source.baseUrl);
  return {
    id: source.id,
    name: source.name,
    version: sourceVersion(source),
    description: "自动生成 · " + (SOURCE_KINDS[source.kind] || "站源") + " · " + host,
    runtime: "js",
    api: 1,
    adult: source.adult === true,
    hosts: host ? [host, "*." + host] : [],
    capabilities: ["search"],
    group: source.id,
    groupName: source.name,
    entryName: source.name,
    baseUrl: source.baseUrl,
  };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();
function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function makeZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(String(file.data), "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, end]);
}
function sourceZip(source) {
  return makeZip([
    { name: "manifest.json", data: JSON.stringify(moduleManifest(source), null, 2) },
    { name: "main.js", data: moduleText(source) },
  ]);
}
function sourceZipUrl(source) {
  return PUBLIC_BASE + "/ds/modules/" + encodeURIComponent(source.id) + "-" + encodeURIComponent(sourceVersion(source)) + ".zip";
}
function publicSource(source) {
  const builtin = source.builtin === true;
  return {
    id: source.id,
    name: source.name,
    version: builtin ? "" : sourceVersion(source),
    url: builtin ? "" : sourceZipUrl(source),
    enabled: source.enabled !== false,
    adult: source.adult === true,
    kind: source.kind || "maccms",
    builtin: builtin,
    mirror: source.baseUrl,
    host: hostOf(source.baseUrl),
  };
}
function adminSource(source) {
  return Object.assign(publicSource(source), {
    apiUrl: source.apiUrl,
    status: source.status || "ok",
    error: source.error || "",
    checkedAt: source.checkedAt || 0,
    createdAt: source.createdAt || 0,
    total: source.total || 0,
  });
}

const admin = readJson(ADMIN_FILE, null) || {};
if (!admin.password) {
  admin.password = crypto.randomBytes(9).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  admin.user = admin.user || "admin";
  writeJson(ADMIN_FILE, admin);
}

const SESSION_FILE = path.join(__dirname, "sessions.json");
const SESSION_TTL = 7 * 24 * 3600 * 1000;
let sessions = readJson(SESSION_FILE, {});
function saveSessions() {
  const now = Date.now();
  for (const key of Object.keys(sessions)) {
    if (!sessions[key] || sessions[key] < now) delete sessions[key];
  }
  writeJson(SESSION_FILE, sessions);
}
function newSession() {
  const token = crypto.randomBytes(24).toString("hex");
  sessions[token] = Date.now() + SESSION_TTL;
  saveSessions();
  return token;
}
function cookieValue(req, name) {
  const raw = String(req.headers.cookie || "");
  const parts = raw.split(";");
  for (const part of parts) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return "";
}

let saveDataTimer = null;
function saveData() {
  if (saveDataTimer) return;
  saveDataTimer = setTimeout(() => {
    saveDataTimer = null;
    writeJson(DATA_FILE, store);
  }, 300);
}

let statsTimer = null;
function saveStats() {
  if (statsTimer) return;
  statsTimer = setTimeout(() => {
    statsTimer = null;
    writeJson(STATS_FILE, stats);
  }, 400);
}

function today() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function bump(day, key) {
  const bucket = stats.days[day] || (stats.days[day] = {});
  bucket[key] = (bucket[key] || 0) + 1;
  if (Object.keys(stats.days).length > 120) {
    const keys = Object.keys(stats.days).sort();
    while (keys.length > 120) delete stats.days[keys.shift()];
  }
  saveStats();
}

function touchDevice(id) {
  if (!id) return;
  const now = Date.now();
  const day = today();
  const bucket = stats.days[day] || (stats.days[day] = {});
  let changed = false;
  if (!stats.deviceFirst[id]) {
    stats.deviceFirst[id] = now;
    bucket.newdevice = (bucket.newdevice || 0) + 1;
    changed = true;
  }
  if (stats.lastActiveDay[id] !== day) {
    stats.lastActiveDay[id] = day;
    bucket.active = (bucket.active || 0) + 1;
    changed = true;
  }
  if (!stats.deviceLast[id] || now - stats.deviceLast[id] > 60000) {
    stats.deviceLast[id] = now;
    changed = true;
  }
  if (stats.devices.indexOf(id) < 0) {
    stats.devices.push(id);
    if (stats.devices.length > 50000) {
      const dropped = stats.devices.splice(0, stats.devices.length - 50000);
      for (const old of dropped) {
        delete stats.deviceFirst[old];
        delete stats.deviceLast[old];
        delete stats.lastActiveDay[old];
      }
    }
    changed = true;
  }
  if (changed) saveStats();
}

function who(req, body) {
  const user = String(req.headers["x-lp-user"] || "").trim();
  if (user) return "u:" + user.slice(0, 64);
  const device = String((body && body.device) || req.headers["x-device-id"] || "").trim();
  if (!device) return "";
  return "d:" + crypto.createHash("sha1").update(device).digest("hex").slice(0, 16);
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        resolve({});
      }
    });
    req.on("error", () => resolve(null));
  });
}

function readText(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        req.destroy();
        resolve("");
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

function json(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "content-type,x-lp-user,x-device-id",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  res.end(body);
}

function html(res, code, body) {
  res.writeHead(code, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function authed(req) {
  const token = cookieValue(req, "hb_admin");
  if (!token) return false;
  const expire = sessions[token];
  if (!expire || expire < Date.now()) {
    delete sessions[token];
    return false;
  }
  return true;
}

/* ===================== 登录页（GitHub 风格） ===================== */
function loginPage(message) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>登录 · 黑白短剧库后台</title>
<style>
:root{--canvas:#ffffff;--subtle:#f6f8fa;--border:#d0d7de;--fg:#1f2328;--muted:#656d76;--accent:#0969da;--danger:#cf222e}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--subtle);color:var(--fg);font:14px/1.5 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;padding:20px}
.box{width:100%;max-width:340px;background:#fff;border:1px solid var(--border);border-radius:6px;padding:22px}
h1{font-size:17px;margin:0 0 4px;font-weight:600}
p.sub{font-size:12.5px;color:var(--muted);margin:0 0 18px}
label{display:block;font-size:12.5px;font-weight:600;margin:12px 0 5px}
input{width:100%;background:#fff;border:1px solid var(--border);border-radius:6px;color:var(--fg);padding:7px 10px;font:14px/1.5 inherit}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(9,105,218,.15);outline:none}
button{margin-top:18px;width:100%;background:#1f883d;border:1px solid rgba(31,35,40,.15);color:#fff;font-weight:600;border-radius:6px;padding:8px;font-size:14px;cursor:pointer}
button:hover{background:#1a7f37}
.err{color:var(--danger);font-size:12.5px;margin-top:12px;min-height:16px}
</style></head><body>
<form class="box" method="post" action="/ds/admin/login">
  <h1>黑白短剧库 · 后台</h1>
  <p class="sub">用站长账号登录，和幻想乐园后台同一套。</p>
  <label>账号</label>
  <input type="text" name="user" autocomplete="username" autocapitalize="off" spellcheck="false">
  <label>密码</label>
  <input type="password" name="password" autocomplete="current-password">
  <button type="submit">登录</button>
  <div class="err">${message ? message : ""}</div>
</form>
</body></html>`;
}

/* ===================== 后台数据聚合 ===================== */
function collectComments(limit) {
  const all = [];
  for (const id of Object.keys(store.comments)) {
    const list = store.comments[id] || [];
    for (const item of list) {
      all.push({ drama: id, id: item.id, name: item.name, text: item.text, at: item.at });
    }
  }
  all.sort((a, b) => (b.at || 0) - (a.at || 0));
  return all.slice(0, limit || 200);
}

function overview() {
  const days = Object.keys(stats.days).sort().slice(-14);
  const todayKey = today();
  const todayData = stats.days[todayKey] || {};
  let likeTotal = 0;
  let commentTotal = 0;
  for (const id of Object.keys(store.likes)) likeTotal += (store.likes[id] || []).length;
  for (const id of Object.keys(store.comments)) commentTotal += (store.comments[id] || []).length;
  const versions = Object.keys(stats.versions)
    .map((v) => ({ version: v, count: stats.versions[v] || 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const now = Date.now();
  let online = 0;
  for (const id of Object.keys(stats.deviceLast)) {
    if ((stats.deviceLast[id] || 0) >= now - 5 * 60 * 1000) online++;
  }
  const firsts = stats.deviceFirst || {};
  const knownUsers = Object.keys(firsts).length;
  const users = knownUsers || stats.devices.length;
  const monthMap = {};
  for (const id of Object.keys(firsts)) {
    const ts = firsts[id];
    if (!ts) continue;
    const d = new Date(ts + 8 * 3600 * 1000);
    const key = d.toISOString().slice(0, 7);
    monthMap[key] = (monthMap[key] || 0) + 1;
  }
  const monthsAll = Object.keys(monthMap).sort();
  const months = monthsAll.slice(-9);
  let cumulative = 0;
  for (const key of monthsAll) {
    if (months.length && key < months[0]) cumulative += monthMap[key];
  }
  const monthly = months.map((key) => {
    cumulative += monthMap[key];
    return { month: key, total: cumulative, added: monthMap[key] };
  });
  const week = Object.keys(stats.days).sort().slice(-7).map((day) => ({
    day: day,
    active: (stats.days[day] || {}).active || 0,
    newdevice: (stats.days[day] || {}).newdevice || 0,
  }));

  return {
    devices: users,
    dramas: Object.keys(store.likes).length,
    likes: likeTotal,
    comments: commentTotal,
    online: online,
    monthly: monthly,
    week: week,
    today: {
      launch: todayData.launch || 0,
      like: todayData.like || 0,
      comment: todayData.comment || 0,
      newdevice: todayData.newdevice || 0,
      active: todayData.active || 0,
    },
    days: days.map((day) => ({
      day: day,
      launch: (stats.days[day] || {}).launch || 0,
      like: (stats.days[day] || {}).like || 0,
      comment: (stats.days[day] || {}).comment || 0,
      active: (stats.days[day] || {}).active || 0,
      newdevice: (stats.days[day] || {}).newdevice || 0,
    })),
    versions: versions,
  };
}

function topDramas() {
  const ids = {};
  for (const id of Object.keys(store.likes)) ids[id] = true;
  for (const id of Object.keys(store.comments)) ids[id] = true;
  return Object.keys(ids)
    .map((id) => ({
      id: id,
      likes: (store.likes[id] || []).length,
      comments: (store.comments[id] || []).length,
    }))
    .sort((a, b) => b.likes + b.comments - (a.likes + a.comments))
    .slice(0, 200);
}

function devicesList(limit) {
  const list = stats.devices.slice(-(limit || 500));
  return list.map((id, i) => ({ index: stats.devices.length - list.length + i + 1, id: id }));
}

/* ===================== 后台页面（GitHub 风格） ===================== */
function adminPage() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>黑白短剧库 · 后台</title>
<style>
:root{
  --canvas:#ffffff;--subtle:#f6f8fa;--border:#d0d7de;--border-muted:#eaeef2;
  --fg:#1f2328;--muted:#656d76;--subtle-fg:#8b949e;
  --accent:#0969da;--accent-subtle:#ddf4ff;
  --success:#1a7f37;--success-subtle:#dafbe1;
  --danger:#cf222e;--danger-subtle:#ffebe9;
  --attention:#9a6700;--attention-subtle:#fff8c5;
  --radius:6px;--side-w:220px;
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;height:100%}
body{background:var(--canvas);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",Roboto,sans-serif;-webkit-font-smoothing:antialiased;display:flex;overflow:hidden}
button{font:inherit;color:inherit;border:0;background:none;cursor:pointer}
:focus,:focus-visible{outline:none}
a{color:var(--accent);text-decoration:none}
.sidebar{width:var(--side-w);flex:0 0 auto;height:100%;background:var(--subtle);border-right:1px solid var(--border);display:flex;flex-direction:column;overflow:hidden;transition:margin .18s ease}
.brand{height:52px;flex:0 0 auto;display:flex;align-items:center;gap:9px;padding:0 14px;border-bottom:1px solid var(--border)}
.brand .logo{width:24px;height:24px;border-radius:6px;background:#1f2328;display:grid;place-items:center;flex:0 0 auto}
.brand .logo svg{width:14px;height:14px;color:#fff}
.brand b{font-size:13.5px;letter-spacing:.2px;white-space:nowrap}
.brand small{display:block;font-size:10px;color:var(--subtle-fg);font-weight:400;margin-top:-1px}
.nav{flex:1;overflow-y:auto;padding:8px}
.nav-item{display:flex;align-items:center;gap:8px;width:100%;padding:7px 9px;border-radius:6px;color:var(--fg);font-size:13px;text-align:left}
.nav-item svg{width:15px;height:15px;flex:0 0 auto;color:var(--muted)}
.nav-item:hover{background:#eaeef2}
.nav-item.active{background:#fff;box-shadow:inset 0 0 0 1px var(--border);font-weight:600}
.nav-item.active svg{color:var(--fg)}
.side-foot{padding:10px 14px;border-top:1px solid var(--border);font-size:11px;color:var(--subtle-fg);display:flex;align-items:center;gap:5px}
.main{flex:1;min-width:0;height:100%;display:flex;flex-direction:column}
.topbar{height:52px;flex:0 0 auto;display:flex;align-items:center;gap:12px;padding:0 16px;border-bottom:1px solid var(--border)}
.icon-btn{width:30px;height:30px;border-radius:6px;display:grid;place-items:center;color:var(--muted)}
.icon-btn:hover{background:var(--subtle);color:var(--fg)}
.icon-btn svg{width:17px;height:17px}
.crumb{font-size:13px;color:var(--muted)}
.crumb b{color:var(--fg);font-weight:600}
.top-right{margin-left:auto;display:flex;align-items:center;gap:6px}
.me{display:flex;align-items:center;gap:7px;padding:3px 9px 3px 3px;border-radius:999px;border:1px solid var(--border);font-size:12px}
.me .dot{width:24px;height:24px;border-radius:50%;background:#eaeef2;display:grid;place-items:center;font-size:11px;color:#57606a}
.content{flex:1;overflow-y:auto;padding:20px 24px 40px}
.page{display:none}
.page.active{display:block}
.page-head{display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;flex-wrap:wrap}
.page-head h1{margin:0;font-size:20px;font-weight:600;letter-spacing:-.2px;line-height:1.3}
.page-head p{margin:2px 0 0;font-size:12.5px;color:var(--muted)}
.page-actions{margin-left:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.btn{height:30px;padding:0 12px;border-radius:6px;font-size:12.5px;display:inline-flex;align-items:center;gap:6px;background:var(--subtle);border:1px solid var(--border);color:var(--fg);white-space:nowrap}
.btn:hover{background:#f3f4f6;border-color:#b6c0ca}
.btn.primary{background:#1f883d;border-color:rgba(31,35,40,.15);color:#fff}
.btn.primary:hover{background:#1a7f37}
.btn.sm{height:26px;padding:0 9px;font-size:12px}
.btn.danger{color:var(--danger);background:#fff}
.btn svg{width:14px;height:14px}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px}
.kpis.kpis-3{grid-template-columns:repeat(3,1fr)}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media (max-width:1080px){.grid2{grid-template-columns:1fr}}
.kpi{border:1px solid var(--border);border-radius:6px;padding:14px 16px;background:#fff}
.kpi .k-label{font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px}
.kpi .k-label svg{width:14px;height:14px;color:var(--subtle-fg)}
.kpi .k-value{font-size:26px;font-weight:600;letter-spacing:-.5px;margin-top:6px;line-height:1.15}
.kpi .k-sub{font-size:11.5px;color:var(--subtle-fg);margin-top:4px}
.card{background:#fff;border:1px solid var(--border);border-radius:6px;margin-bottom:16px}
.card-h{padding:12px 16px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.card-h h2{margin:0;font-size:14px;font-weight:600}
.card-h .spacer{flex:1}
.card-b{padding:16px}
.table-wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:600;font-size:12px;color:var(--muted);padding:9px 14px;border-bottom:1px solid var(--border);white-space:nowrap;background:var(--subtle)}
td{padding:10px 14px;border-bottom:1px solid var(--border-muted);white-space:nowrap;vertical-align:middle}
tbody tr:last-child td{border-bottom:0}
tbody tr:hover td{background:#f9fafb}
.mono{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--muted)}
.tag{display:inline-flex;align-items:center;gap:4px;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:500;border:1px solid transparent}
.tag.ok{background:var(--success-subtle);color:var(--success);border-color:#aceebb}
.tag.warn{background:var(--attention-subtle);color:var(--attention);border-color:#f5e08a}
.tag.bad{background:var(--danger-subtle);color:var(--danger);border-color:#ffcecb}
.tag.info{background:var(--accent-subtle);color:var(--accent);border-color:#b6e3ff}
.row-actions{display:flex;gap:6px}
.row-actions button{color:var(--accent);font-size:12px;padding:2px 3px}
.row-actions button:hover{text-decoration:underline}
.row-actions button.del{color:var(--danger)}
.filters{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.input{height:30px;padding:0 9px;border:1px solid var(--border);border-radius:6px;background:#fff;font-size:12.5px;color:var(--fg);min-width:180px}
.input::placeholder{color:var(--subtle-fg)}
.input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(9,105,218,.15)}
select.input{min-width:120px}
.form-row{display:grid;grid-template-columns:200px 1fr;gap:16px;padding:12px 0;border-bottom:1px solid var(--border-muted);align-items:start}
.form-row:last-child{border-bottom:0}
.form-row .flabel{font-size:13px;font-weight:600;padding-top:6px}
.form-row .flabel small{display:block;font-weight:400;font-size:11.5px;color:var(--muted);margin-top:2px;line-height:1.4}
.form-row .fctl{display:flex;flex-direction:column;gap:6px;max-width:520px}
.form-row .fctl .input,.form-row .fctl textarea{width:100%;min-width:0}
textarea.input{height:76px;padding:8px 9px;resize:vertical}
.switch{position:relative;display:inline-flex;align-items:center;gap:8px;font-size:12.5px;color:var(--muted);cursor:pointer}
.switch input{display:none}
.switch .track{width:34px;height:20px;border-radius:999px;background:#d0d7de;position:relative;transition:.15s}
.switch .track::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.2);transition:.15s}
.switch input:checked + .track{background:#1f883d}
.switch input:checked + .track::after{transform:translateX(14px)}
.chart-box{border:1px solid var(--border);border-radius:6px;padding:14px 16px 8px;background:#fff;min-width:0;margin-bottom:16px}
.chart-box h3{margin:0;font-size:13px;font-weight:600}
.chart-box .desc{font-size:11.5px;color:var(--muted);margin:2px 0 12px}
.chart-box svg{display:block;width:100%;height:auto}
.axis{fill:#8b949e;font-size:10px;font-family:inherit}
.grid-l{stroke:#eaeef2;stroke-width:1}
.tip{position:absolute;pointer-events:none;background:#1f2328;color:#fff;border-radius:6px;padding:5px 9px;font-size:11px;opacity:0;transition:.1s;white-space:nowrap;z-index:5}
.tip.show{opacity:1}
.empty{padding:44px 20px;text-align:center;color:var(--muted);font-size:13px}
.pager{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-top:1px solid var(--border);font-size:12px;color:var(--muted);flex-wrap:wrap;gap:8px}
.toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,10px);background:#1f2328;color:#fff;padding:8px 16px;border-radius:6px;font-size:12.5px;opacity:0;pointer-events:none;transition:.2s;z-index:99;max-width:80vw}
.toast.show{opacity:1;transform:translate(-50%,0)}
.scrim{position:fixed;inset:0;background:rgba(31,35,40,.4);z-index:55;display:none}
.scrim.show{display:block}
@media (max-width:1080px){
  .kpis{grid-template-columns:repeat(2,1fr)}
  .form-row{grid-template-columns:1fr;gap:6px}
  .form-row .flabel{padding-top:0}
}
@media (max-width:760px){
  .sidebar{position:fixed;left:0;top:0;bottom:0;z-index:60;margin-left:calc(-1 * var(--side-w));box-shadow:8px 0 24px rgba(31,35,40,.12)}
  .sidebar.open{margin-left:0}
  .content{padding:14px 12px 32px}
  .topbar{padding:0 10px}
  .kpis{grid-template-columns:repeat(2,1fr);gap:8px}
  .kpi .k-value{font-size:21px}
  .page-head h1{font-size:17px}
  table{font-size:12px}
  th,td{padding:8px 10px}
}
</style></head><body>
<div class="scrim" id="scrim"></div>
<aside class="sidebar" id="sidebar">
  <div class="brand">
    <div class="logo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 3 7v6c0 5 3.8 8 9 9 5.2-1 9-4 9-9V7z"/><path d="m8.5 12 2.3 2.3L15.8 9"/></svg></div>
    <div><b>黑白短剧库</b><small>运营后台</small></div>
  </div>
  <nav class="nav" id="nav"></nav>
  <div class="side-foot">
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 2"/></svg>
    <span id="conn">连接中…</span>
  </div>
</aside>
<div class="main">
  <header class="topbar">
    <button class="icon-btn" id="menuToggle" aria-label="菜单"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18M3 12h18M3 18h18"/></svg></button>
    <div class="crumb" id="crumb">仪表盘</div>
    <div class="top-right">
      <button class="icon-btn" aria-label="刷新" onclick="loadPage()"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg></button>
      <div class="me"><span class="dot">站</span><span>站长</span></div>
      <a class="btn sm" href="/ds/admin/logout">退出</a>
    </div>
  </header>
  <div class="content" id="content">
    <section class="page active" id="page-dashboard">
      <div class="page-head"><div><h1>仪表盘</h1><p id="statTime">正在读取…</p></div></div>
      <div class="kpis" id="kpis"></div>
      <div class="kpis kpis-3" id="kpis2"></div>
      <div class="grid2">
        <div class="chart-box"><h3>日活跃设备（近 7 天）</h3><p class="desc">当天启动过 App 的设备数，按设备去重</p><div id="chartWeek" style="position:relative"></div></div>
        <div class="chart-box"><h3>设备总量（近 9 个月）</h3><p class="desc">每月月底累计的设备数</p><div id="chartMonthly" style="position:relative"></div></div>
      </div>
      <div class="chart-box"><h3>近 14 天启动</h3><p class="desc">App 每次启动会上报一次（/ds/event）</p><div id="chartLaunch" style="position:relative"></div></div>
      <div class="card"><div class="card-h"><h2>版本分布</h2><div class="spacer"></div><span class="tag info" id="deviceCount">—</span></div>
        <div class="table-wrap"><table><thead><tr><th>版本</th><th>启动次数</th></tr></thead><tbody id="versionRows"></tbody></table></div></div>
    </section>
    <section class="page" id="page-comments">
      <div class="page-head"><div><h1>评论管理</h1><p>App 内对剧集的评论，按时间倒序</p></div><div class="page-actions"><button class="btn" onclick="loadComments()">刷新</button></div></div>
      <div class="card"><div class="filters"><input class="input" id="commentSearch" placeholder="搜昵称 / 内容 / 剧集 id" oninput="renderComments()"><button class="btn sm" onclick="loadComments()">刷新</button><span class="mono" id="commentCount"></span></div>
        <div class="table-wrap"><table><thead><tr><th>剧集</th><th>昵称</th><th>内容</th><th>时间</th><th>操作</th></tr></thead><tbody id="commentRows"></tbody></table></div></div>
    </section>
    <section class="page" id="page-likes">
      <div class="page-head"><div><h1>点赞与热门</h1><p>按赞数 + 评论数排序</p></div><div class="page-actions"><button class="btn" onclick="loadTop()">刷新</button></div></div>
      <div class="card"><div class="table-wrap"><table><thead><tr><th>剧集 id</th><th>赞</th><th>评论</th></tr></thead><tbody id="topRows"></tbody></table></div></div>
    </section>
    <section class="page" id="page-devices">
      <div class="page-head"><div><h1>设备</h1><p>App 上报过启动的设备（哈希 id，不含个人信息）</p></div></div>
      <div class="card"><div class="filters"><span class="mono" id="deviceTotal"></span><input class="input" id="deviceSearch" placeholder="搜设备 id" oninput="renderDevices()"></div>
        <div class="table-wrap"><table><thead><tr><th>#</th><th>设备 id</th></tr></thead><tbody id="deviceRows"></tbody></table></div></div>
    </section>
    <section class="page" id="page-versions">
      <div class="page-head"><div><h1>版本分布</h1><p>App 上报的版本号与启动次数</p></div></div>
      <div class="card"><div class="table-wrap"><table><thead><tr><th>版本</th><th>启动次数</th></tr></thead><tbody id="versionRows2"></tbody></table></div></div>
    </section>
    <section class="page" id="page-config">
      <div class="page-head"><div><h1>软件配置</h1><p>App 启动时拉 /ds/config，改完保存即生效</p></div><div class="page-actions"><button class="btn primary" onclick="saveConfig()">保存修改</button></div></div>
      <div class="card"><div class="card-b">
        <div class="form-row"><div class="flabel">公告<small>进 App 弹一次，留空不弹</small></div><div class="fctl"><textarea class="input" id="cf_notice"></textarea></div></div>
        <div class="form-row"><div class="flabel">默认站源<small>留空 = 用 App 内置的</small></div><div class="fctl"><input class="input" id="cf_defaultSource" placeholder="hongguo"></div></div>
        <div class="form-row"><div class="flabel">隐藏站源<small>逗号分隔</small></div><div class="fctl"><input class="input" id="cf_hiddenSources" placeholder="huangdoushuang"></div></div>
        <div class="form-row"><div class="flabel">最低可用版本<small>低于这个版本的 App 会提示更新</small></div><div class="fctl"><input class="input" id="cf_minVersion" placeholder="1.1.12+207"></div></div>
        <div class="form-row"><div class="flabel">最新版本</div><div class="fctl"><input class="input" id="cf_latestVersion" placeholder="1.1.21+216"></div></div>
        <div class="form-row"><div class="flabel">更新地址</div><div class="fctl"><input class="input" id="cf_updateUrl" placeholder="https://github.com/chomer158/heibai-tv/releases/latest"></div></div>
        <div class="form-row"><div class="flabel">评论区<small>关掉后 App 内不能发评论</small></div><div class="fctl"><label class="switch"><input type="checkbox" id="cf_commentsOpen"><span class="track"></span><span>开启评论</span></label></div></div>
        <div class="form-row"><div class="flabel">强制更新<small>打开后，低于最新版的 App 必须更新才能继续用</small></div><div class="fctl"><label class="switch"><input type="checkbox" id="cf_forceUpdate"><span class="track"></span><span>必须更新才能用</span></label></div></div>
      </div></div>
      <div class="card"><div class="card-h"><h2>更新检查接口</h2></div><div class="card-b">
        <p class="mono" id="apiHint"></p>
        <p style="font-size:12.5px;color:#656d76">App 通过 <b>/ds/config</b> 读这些配置；版本检查与下载地址由 App 的 native 层用这里的 minVersion / latestVersion / updateUrl 决定。</p>
      </div></div>
    </section>
    <section class="page" id="page-ads">
      <div class="page-head"><div><h1>首页广告</h1><p>挂到 App 首页顶部轮播；图片建议 16:9。</p></div><div class="page-actions"><button class="btn" onclick="loadAds()">刷新</button></div></div>
      <div class="card"><div class="card-h"><h2>广告列表</h2><div class="spacer"></div><span class="tag info" id="adCount">—</span></div>
        <div class="table-wrap"><table><thead><tr><th>广告商</th><th>标题</th><th>图片</th><th>链接</th><th>权重</th><th>状态</th><th>点击</th><th>操作</th></tr></thead><tbody id="adRows"></tbody></table></div>
      </div>
      <div class="card"><div class="card-h"><h2>新增 / 编辑</h2></div><div class="card-b">
        <input type="hidden" id="ad_id">
        <div class="form-row"><div class="flabel">广告商</div><div class="fctl"><input class="input" id="ad_advertiser" placeholder="比如 软件库"></div></div>
        <div class="form-row"><div class="flabel">标题<small>轮播图上显示</small></div><div class="fctl"><input class="input" id="ad_title" placeholder="暑期上新"></div></div>
        <div class="form-row"><div class="flabel">图片地址<small>https:// 开头</small></div><div class="fctl"><input class="input" id="ad_image" placeholder="https://.../banner.jpg"></div></div>
        <div class="form-row"><div class="flabel">点击跳转</div><div class="fctl"><input class="input" id="ad_link" placeholder="https://..."></div></div>
        <div class="form-row"><div class="flabel">权重<small>大的排前面</small></div><div class="fctl"><input class="input" id="ad_weight" type="number" value="0"></div></div>
        <div class="form-row"><div class="flabel">开始时间<small>留空=立即</small></div><div class="fctl"><input class="input" id="ad_start" type="datetime-local"></div></div>
        <div class="form-row"><div class="flabel">结束时间<small>留空=永久</small></div><div class="fctl"><input class="input" id="ad_end" type="datetime-local"></div></div>
        <div class="form-row"><div class="flabel">启用</div><div class="fctl"><label class="switch"><input type="checkbox" id="ad_enabled" checked><span class="track"></span><span>上线</span></label></div></div>
        <div style="margin-top:12px"><button class="btn primary" onclick="saveAd()">保存广告</button> <button class="btn" onclick="resetAdForm()">清空</button></div>
      </div></div>
    </section>
    <section class="page" id="page-sources">
      <div class="page-head"><div><h1>站源</h1><p>贴一个短剧站首页，自动识别苹果CMS接口并生成新站源；App 启动时自动安装、更新。</p></div><div class="page-actions"><button class="btn" onclick="loadSources()">刷新</button></div></div>
      <div class="card">
        <div class="card-h"><h2>添加站源</h2><div class="spacer"></div><span class="tag info" id="srcCount">—</span></div>
        <div class="card-b">
          <div class="form-row"><div class="flabel">站点网址<small>短剧站首页，或 api.php/provide/vod/ 接口地址</small></div><div class="fctl"><input class="input" id="srcUrl" placeholder="https://example.com"></div></div>
          <div class="form-row"><div class="flabel">名称<small>识别后自动填，可以改</small></div><div class="fctl"><input class="input" id="srcName" placeholder="识别后自动填"></div></div>
          <div class="form-row"><div class="flabel">限制级</div><div class="fctl"><label class="switch"><input type="checkbox" id="srcAdult"><span class="track"></span><span>成人内容</span></label></div></div>
          <div style="margin-top:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <button class="btn primary" id="probeBtn" onclick="probeSource()">识别</button>
            <button class="btn primary" id="addSrcBtn" style="display:none" onclick="addSource()">确认生成</button>
            <span class="mono" id="probeMsg"></span>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-h"><h2>已添加的站源</h2><div class="spacer"></div><span class="mono" id="srcHint"></span></div>
        <div class="table-wrap"><table><thead><tr><th>名称</th><th>标识</th><th>接口</th><th>状态</th><th>启用</th><th>操作</th></tr></thead><tbody id="srcRows"></tbody></table></div>
      </div>
      <div class="card" id="srcEditCard" style="display:none">
        <div class="card-h"><h2>编辑 / 换镜像</h2><div class="spacer"></div><button class="btn sm" onclick="closeSourceEdit()">收起</button></div>
        <div class="card-b">
          <input type="hidden" id="editSrcId">
          <div class="form-row"><div class="flabel">名称</div><div class="fctl"><input class="input" id="editSrcName"></div></div>
          <div class="form-row"><div class="flabel">镜像网址<small>站点换域名时贴新的首页；保存后会重新识别并生成新版本，App 自动更新</small></div><div class="fctl"><input class="input" id="editSrcBase"></div></div>
          <div class="form-row"><div class="flabel">启用</div><div class="fctl"><label class="switch"><input type="checkbox" id="editSrcEnabled"><span class="track"></span><span>在 App 里显示</span></label></div></div>
          <div style="margin-top:12px;display:flex;gap:8px"><button class="btn primary" onclick="saveSourceEdit()">保存</button><button class="btn danger" onclick="deleteSource()">删除</button></div>
        </div>
      </div>
    </section>
    <section class="page" id="page-system">
      <div class="page-head"><div><h1>系统信息</h1><p>服务状态与数据文件</p></div></div>
      <div class="card"><div class="card-b"><table><tbody id="systemRows"></tbody></table></div></div>
    </section>
  </div>
</div>
<div class="toast" id="toast"></div>
<script>
(function(){
  "use strict";
  var API = "/ds/admin/api";
  var $ = function(s){ return document.querySelector(s); };
  var esc = function(s){ return String(s==null?"":s).replace(/[&<>"]/g,function(c){ return c==="&"?"&amp;":c==="<"?"&lt;":c===">"?"&gt;":"&quot;"; }); };
  function toast(msg){ var t=$("#toast"); t.textContent=msg; t.classList.add("show"); clearTimeout(t.__tm); t.__tm=setTimeout(function(){ t.classList.remove("show"); },1700); }
  window.toast = toast;
  function j(url, opts){
    opts = opts || {};
    opts.credentials = "include";
    return fetch(url, opts).then(function(r){
      return r.json().catch(function(){ return {}; }).then(function(d){
        if (!r.ok) {
          var err = new Error((d && d.error) || ("HTTP " + r.status));
          err.payload = d;
          throw err;
        }
        return d;
      });
    });
  }
  function fmtTime(ms){ if(!ms) return ""; var d=new Date(ms); function p(n){return n<10?"0"+n:""+n;} return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate())+" "+p(d.getHours())+":"+p(d.getMinutes()); }

  var NAV = [
    {id:"dashboard", label:"仪表盘", icon:"grid"},
    {id:"comments", label:"评论管理", icon:"msg"},
    {id:"likes", label:"点赞与热门", icon:"star"},
    {id:"ads", label:"首页广告", icon:"star"},
    {id:"sources", label:"站源", icon:"link"},
    {id:"devices", label:"设备", icon:"dev"},
    {id:"versions", label:"版本分布", icon:"tag"},
    {id:"config", label:"软件配置", icon:"gear"},
    {id:"system", label:"系统信息", icon:"info"}
  ];
  var ICON = {
    grid:'<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
    msg:'<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    star:'<path d="M12 2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.3 5.9 20.6l1.4-6.8L2.2 9.1l6.9-.8z"/>',
    dev:'<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M9 18h6"/>',
    tag:'<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
    gear:'<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    info:'<circle cx="12" cy="12" r="9"/><path d="M12 16v-5M12 8h.01"/>',
    link:'<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.5-1.5"/>'
  };
  function icon(n){ return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+(ICON[n]||ICON.info)+'</svg>'; }

  var current = "dashboard";
  function renderNav(){
    $("#nav").innerHTML = NAV.map(function(n){
      return '<button class="nav-item'+(current===n.id?" active":"")+'" data-page="'+n.id+'">'+icon(n.icon)+'<span>'+n.label+'</span></button>';
    }).join("");
  }
  function show(id){
    current = id;
    document.querySelectorAll(".page").forEach(function(p){ p.classList.toggle("active", p.id==="page-"+id); });
    var meta = NAV.filter(function(n){ return n.id===id; })[0];
    $("#crumb").innerHTML = meta ? "<b>"+meta.label+"</b>" : "";
    document.querySelector(".content").scrollTop = 0;
    renderNav();
    if (id==="dashboard") loadDashboard();
    if (id==="comments") loadComments();
    if (id==="ads") loadAds();
    if (id==="sources") loadSources();
    if (id==="likes") loadTop();
    if (id==="devices") loadDevices();
    if (id==="versions") loadVersions();
    if (id==="config") loadConfig();
    if (id==="system") loadSystem();
  }
  window.show = show;
  document.addEventListener("click", function(e){
    var b = e.target.closest("[data-page]");
    if (b){ show(b.getAttribute("data-page")); return; }
  });
  $("#menuToggle").addEventListener("click", function(){
    if (window.innerWidth<=760){ var s=$("#sidebar"); s.classList.toggle("open"); $("#scrim").classList.toggle("show", s.classList.contains("open")); }
    else { $("#sidebar").style.marginLeft = $("#sidebar").style.marginLeft==="-220px" ? "0" : "-220px"; }
  });
  $("#scrim").addEventListener("click", function(){ $("#sidebar").classList.remove("open"); $("#scrim").classList.remove("show"); });

  "use strict";
  // ===== 图表 =====
  var NS="http://www.w3.org/2000/svg";
  function el(n,a){ var e=document.createElementNS(NS,n); for(var k in a) e.setAttribute(k,a[k]); return e; }
  function drawBars(sel, vals, labels, color){
    var box=$(sel); if(!box) return; box.innerHTML="";
    var w=Math.max(box.clientWidth||620,280), h=200, pl=44, pr=8, pt=10, pb=24;
    var iw=w-pl-pr, ih=h-pt-pb;
    var max=1; vals.forEach(function(v){ if(v>max) max=v; });
    max = Math.max(1, Math.ceil(max*1.2));
    var svg=el("svg",{viewBox:"0 0 "+w+" "+h,width:w,height:h});
    for(var i=0;i<=4;i++){
      var y=pt+ih-ih*i/4;
      svg.appendChild(el("line",{x1:pl,y1:y,x2:w-pr,y2:y,class:"grid-l"}));
      var t=el("text",{x:pl-8,y:y+3,"text-anchor":"end",class:"axis"}); t.textContent=Math.round(max*i/4); svg.appendChild(t);
    }
    var gap=iw/vals.length, bw=Math.min(28,gap*0.5);
    var tip=document.createElement("div"); tip.className="tip"; box.appendChild(tip);
    vals.forEach(function(v,idx){
      var cx=pl+gap*idx+gap/2, bh=v/max*ih, y=pt+ih-bh, r=Math.min(3,bw/3);
      var p=el("path",{d:"M"+(cx-bw/2)+" "+(y+r)+" Q"+(cx-bw/2)+" "+y+" "+(cx-bw/2+r)+" "+y+" L"+(cx+bw/2-r)+" "+y+" Q"+(cx+bw/2)+" "+y+" "+(cx+bw/2)+" "+(y+r)+" L"+(cx+bw/2)+" "+(pt+ih)+" L"+(cx-bw/2)+" "+(pt+ih)+" Z",fill:color||"#0969da"});
      svg.appendChild(p);
      var lt=el("text",{x:cx,y:h-7,"text-anchor":"middle",class:"axis"}); lt.textContent=labels[idx]; svg.appendChild(lt);
      p.addEventListener("mousemove",function(ev){ var rr=box.getBoundingClientRect(); tip.innerHTML="<b>"+labels[idx]+"</b><br>"+v; tip.style.left=(ev.clientX-rr.left+10)+"px"; tip.style.top=(ev.clientY-rr.top-10)+"px"; tip.classList.add("show"); });
      p.addEventListener("mouseleave",function(){ tip.classList.remove("show"); });
    });
    box.appendChild(svg);
  }

  function drawLine(sel, vals, labels){
    var box=$(sel); if(!box) return; box.innerHTML="";
    var w=Math.max(box.clientWidth||620,280), h=200, pl=44, pr=12, pt=12, pb=24;
    var iw=w-pl-pr, ih=h-pt-pb;
    var max=1; vals.forEach(function(v){ if(v>max) max=v; });
    max=Math.max(1, Math.ceil(max*1.2));
    var svg=el("svg",{viewBox:"0 0 "+w+" "+h,width:w,height:h});
    for(var i=0;i<=4;i++){
      var y=pt+ih-ih*i/4;
      svg.appendChild(el("line",{x1:pl,y1:y,x2:w-pr,y2:y,class:"grid-l"}));
      var t=el("text",{x:pl-8,y:y+3,"text-anchor":"end",class:"axis"}); t.textContent=Math.round(max*i/4); svg.appendChild(t);
    }
    var pts=vals.map(function(v,idx){
      var x=pl+(vals.length<=1?iw/2:iw*idx/(vals.length-1));
      var y=pt+ih-v/max*ih;
      return [x,y];
    });
    if(pts.length){
      var area="M"+pts[0][0]+" "+(pt+ih)+" "+pts.map(function(p){return "L"+p[0]+" "+p[1];}).join(" ")+" L"+pts[pts.length-1][0]+" "+(pt+ih)+" Z";
      svg.appendChild(el("path",{d:area,fill:"rgba(9,105,218,.10)"}));
      var line=pts.map(function(p,i){return (i?"L":"M")+p[0]+" "+p[1];}).join(" ");
      svg.appendChild(el("path",{d:line,fill:"none",stroke:"#0969da","stroke-width":2,"stroke-linejoin":"round","stroke-linecap":"round"}));
      pts.forEach(function(p,i){
        svg.appendChild(el("circle",{cx:p[0],cy:p[1],r:3,fill:"#0969da"}));
        var t=el("text",{x:p[0],y:h-7,"text-anchor":"middle",class:"axis"}); t.textContent=labels[i]; svg.appendChild(t);
      });
    }
    box.appendChild(svg);
  }

  var dashCache = null;
  function loadDashboard(){
    j(API+"/overview").then(function(d){
      dashCache = d;
      $("#conn").textContent = "已连接";
      $("#statTime").textContent = "统计时间 " + fmtTime(Date.now()) + " · 数据来自 App 上报";
      var t = d.today || {};
      var cards = [
        ["用户总数", d.devices, "按设备去重，相当于用户数", "dev"],
        ["资源总数", d.dramas, "有点赞或评论的剧集", "star"],
        ["今日注册", t.newdevice||0, "今天第一次出现的设备", "grid"],
        ["今日活跃", t.active||0, "今天启动过 App 的设备", "msg"]
      ];
      $("#kpis").innerHTML = cards.map(function(c){
        return '<div class="kpi"><div class="k-label">'+icon(c[3])+' '+c[0]+'</div><div class="k-value">'+esc(c[1])+'</div><div class="k-sub">'+esc(c[2])+'</div></div>';
      }).join("");
      var more = [
        ["在线人数", d.online||0, "最近 5 分钟有上报", "info"],
        ["今日启动", t.launch||0, "每 5 分钟自动刷新", "grid"],
        ["今日互动", (t.like||0) + (t.comment||0), "点赞 " + (t.like||0) + " · 评论 " + (t.comment||0), "star"]
      ];
      var box2 = $("#kpis2");
      if (box2) box2.innerHTML = more.map(function(c){
        return '<div class="kpi"><div class="k-label">'+icon(c[3])+' '+c[0]+'</div><div class="k-value">'+esc(c[1])+'</div><div class="k-sub">'+esc(c[2])+'</div></div>';
      }).join("");
      var days = d.days || [];
      drawBars("#chartLaunch", days.map(function(x){ return x.launch; }), days.map(function(x){ return x.day.slice(5); }), "#0969da");
      var week = d.week || [];
      drawLine("#chartWeek", week.map(function(x){ return x.active; }), week.map(function(x){ return x.day.slice(5); }));
      var monthly = d.monthly || [];
      drawBars("#chartMonthly", monthly.map(function(x){ return x.total; }), monthly.map(function(x){ return x.month.slice(5) + "月"; }), "#1f883d");
      var rows = (d.versions||[]).map(function(v){ return "<tr><td>"+esc(v.version)+"</td><td>"+esc(v.count)+"</td></tr>"; }).join("");
      $("#versionRows").innerHTML = rows || '<tr><td colspan="2" class="empty">还没有版本数据（App 上报后出现）</td></tr>';
      $("#deviceCount").textContent = "设备 " + d.devices;
    }).catch(function(){ $("#conn").textContent = "连不上服务"; });
  }
  window.loadDashboard = loadDashboard;

  // ===== 首页广告 =====
  var ADS = [];
  function toLocalInput(ms){
    if (!ms) return "";
    var d = new Date(ms);
    function p(n){ return n < 10 ? "0" + n : "" + n; }
    return d.getFullYear() + "-" + p(d.getMonth()+1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
  }
  function fromLocalInput(v){
    if (!v) return 0;
    var t = new Date(v).getTime();
    return isNaN(t) ? 0 : t;
  }
  function loadAds(){
    j(API + "/ads").then(function(d){
      ADS = (d && d.ads) || [];
      renderAds();
    }).catch(function(){ toast("广告读取失败"); });
  }
  window.loadAds = loadAds;
  function renderAds(){
    $("#adCount").textContent = ADS.length + " 条";
    var rows = ADS.map(function(a){
      var state = a.enabled === false ? "下线" : (adActiveClient(a) ? "上线中" : "未到时间");
      return "<tr><td>" + esc(a.advertiser || "-") + "</td><td>" + esc(a.title || "-") + "</td>" +
        "<td>" + (a.image ? "<a href='" + esc(a.image) + "' target='_blank'>看图片</a>" : "-") + "</td>" +
        "<td>" + (a.link ? "<a href='" + esc(a.link) + "' target='_blank'>跳转</a>" : "-") + "</td>" +
        "<td class='mono'>" + (a.weight || 0) + "</td><td>" + state + "</td><td class='mono'>" + (a.clicks || 0) + "</td>" +
        "<td><div class='row-actions'><button data-ad-edit='" + esc(a.id) + "'>编辑</button>" +
        "<button class='del' data-ad-del='" + esc(a.id) + "'>删除</button></div></td></tr>";
    }).join("");
    $("#adRows").innerHTML = rows || '<tr><td colspan="8" class="empty">还没有广告，下面加一条</td></tr>';
  }
  function adActiveClient(a){
    var now = Date.now();
    return a.enabled !== false && (!a.startAt || a.startAt <= now) && (!a.endAt || a.endAt >= now);
  }
  function resetAdForm(){
    $("#ad_id").value = "";
    $("#ad_advertiser").value = "";
    $("#ad_title").value = "";
    $("#ad_image").value = "";
    $("#ad_link").value = "";
    $("#ad_weight").value = "0";
    $("#ad_start").value = "";
    $("#ad_end").value = "";
    $("#ad_enabled").checked = true;
  }
  window.resetAdForm = resetAdForm;
  function editAd(id){
    var a = ADS.filter(function(x){ return x.id === id; })[0];
    if (!a) return;
    $("#ad_id").value = a.id;
    $("#ad_advertiser").value = a.advertiser || "";
    $("#ad_title").value = a.title || "";
    $("#ad_image").value = a.image || "";
    $("#ad_link").value = a.link || "";
    $("#ad_weight").value = String(a.weight || 0);
    $("#ad_start").value = toLocalInput(a.startAt);
    $("#ad_end").value = toLocalInput(a.endAt);
    $("#ad_enabled").checked = a.enabled !== false;
    window.scrollTo(0, document.body.scrollHeight);
  }
  window.editAd = editAd;
  function saveAd(){
    var ad = {
      id: $("#ad_id").value,
      advertiser: $("#ad_advertiser").value,
      title: $("#ad_title").value,
      image: $("#ad_image").value,
      link: $("#ad_link").value,
      weight: Number($("#ad_weight").value) || 0,
      startAt: fromLocalInput($("#ad_start").value),
      endAt: fromLocalInput($("#ad_end").value),
      enabled: $("#ad_enabled").checked
    };
    if (!ad.image && !ad.title) { toast("至少填标题或图片"); return; }
    j(API + "/ads/save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ad: ad })
    }).then(function(){
      toast("已保存");
      resetAdForm();
      loadAds();
    }).catch(function(e){ toast((e && e.message) || "保存失败"); });
  }
  window.saveAd = saveAd;
  document.addEventListener("click", function(e){
    var edit = e.target.closest("[data-ad-edit]");
    if (edit) { editAd(edit.getAttribute("data-ad-edit")); return; }
    var del = e.target.closest("[data-ad-del]");
    if (del) {
      var id = del.getAttribute("data-ad-del");
      if (!confirm("删除这条广告？")) return;
      j(API + "/ads/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: id })
      }).then(function(){ toast("已删除"); loadAds(); }).catch(function(e){ toast((e && e.message) || "删除失败"); });
    }
  });

  // ===== 站源 =====
  var SOURCES = [];
  var PROBED = null;
  function postJson(url, payload){
    return j(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload || {}) });
  }
  function loadSources(){
    j(API + "/sources").then(function(d){
      SOURCES = (d && d.sources) || [];
      renderSources();
    }).catch(function(){ toast("站源读取失败"); });
  }
  window.loadSources = loadSources;
  function sourceById(id){
    for (var i = 0; i < SOURCES.length; i++) if (SOURCES[i].id === id) return SOURCES[i];
    return null;
  }
  function renderSources(){
    $("#srcCount").textContent = SOURCES.length + " 个站源";
    $("#srcHint").textContent = "App 每次启动会核对一次";
    var rows = SOURCES.map(function(s){
      var status = s.builtin
        ? '<span class="tag info">内置</span>'
        : (s.status === "bad"
          ? '<span class="tag bad" title="' + esc(s.error || "") + '">失效</span>'
          : (s.status === "ok" ? '<span class="tag ok">正常</span>' : '<span class="tag warn">未检测</span>'));
      var toggle = '<label class="switch"><input type="checkbox" data-source-toggle="' + esc(s.id) + '" ' + (s.enabled ? "checked" : "") + '><span class="track"></span></label>';
      var actions = s.builtin
        ? '<span class="mono">代码在 App 里</span>'
        : '<div class="row-actions"><button data-source-check="' + esc(s.id) + '">检测</button><button data-source-edit="' + esc(s.id) + '">编辑</button></div>';
      return "<tr><td>" + esc(s.name) + '</td><td class="mono">' + esc(s.id) + '</td><td class="mono" title="' + esc(s.apiUrl || "") + '">' + esc(s.host || s.apiUrl || (s.builtin ? "—" : "")) + "</td><td>" + status + "</td><td>" + toggle + "</td><td>" + actions + "</td></tr>";
    }).join("");
    $("#srcRows").innerHTML = rows || '<tr><td colspan="6" class="empty">还没有站源，上面贴个网址试一下</td></tr>';
  }
  document.addEventListener("change", function(e){
    var target = e.target;
    if (!target || !target.getAttribute) return;
    var id = target.getAttribute("data-source-toggle");
    if (id) toggleSource(id, target.checked);
  });
  document.addEventListener("click", function(e){
    var node = e.target;
    while (node && node !== document) {
      if (node.getAttribute) {
        var check = node.getAttribute("data-source-check");
        var edit = node.getAttribute("data-source-edit");
        if (check) { checkSource(check); return; }
        if (edit) { editSource(edit); return; }
      }
      node = node.parentNode;
    }
  });
  function probeSource(){
    var url = $("#srcUrl").value.trim();
    if (url === "") { toast("先贴个网址"); return; }
    $("#probeMsg").textContent = "正在识别…";
    $("#addSrcBtn").style.display = "none";
    PROBED = null;
    postJson(API + "/sources/probe", { url: url }).then(function(d){
      if (!d || !d.ok) {
        $("#probeMsg").textContent = (d && d.error) || "识别失败";
        toast("没识别出来");
        return;
      }
      PROBED = d.seed;
      if ($("#srcName").value.trim() === "") $("#srcName").value = d.seed.name || "";
      $("#probeMsg").textContent = "识别成功：" + (d.seed.kind === "maccms" ? "苹果CMS" : d.seed.kind) + " · " + (d.seed.total || 0) + " 部 · 示例《" + (d.seed.sample || "") + "》";
      $("#addSrcBtn").style.display = "";
    }).catch(function(){ $("#probeMsg").textContent = "识别请求失败"; });
  }
  window.probeSource = probeSource;
  function addSource(){
    if (!PROBED) { toast("先点「识别」"); return; }
    var name = $("#srcName").value.trim() || PROBED.name;
    postJson(API + "/sources/add", { url: PROBED.baseUrl, name: name, adult: $("#srcAdult").checked }).then(function(d){
      if (!d || !d.ok) { toast((d && d.error) || "添加失败"); return; }
      toast("已生成 " + (d.source && d.source.name || "站源"));
      $("#srcUrl").value = "";
      $("#srcName").value = "";
      $("#srcAdult").checked = false;
      $("#probeMsg").textContent = "";
      $("#addSrcBtn").style.display = "none";
      PROBED = null;
      loadSources();
    }).catch(function(e){ toast((e && e.message) || "添加失败"); });
  }
  window.addSource = addSource;
  function toggleSource(id, enabled){
    postJson(API + "/sources/update", { id: id, enabled: enabled }).then(function(d){
      if (!d || !d.ok) { toast("保存失败"); loadSources(); return; }
      toast(enabled ? "已启用" : "已关闭");
      loadSources();
    }).catch(function(e){ toast((e && e.message) || "保存失败"); loadSources(); });
  }
  window.toggleSource = toggleSource;
  function checkSource(id){
    toast("正在检测…");
    postJson(API + "/sources/check", { id: id }).then(function(d){
      if (!d || !d.ok) { toast((d && d.error) || "检测失败"); }
      else { toast(d.status === "ok" ? "接口正常" : "接口打不开"); }
      loadSources();
    }).catch(function(e){ toast((e && e.message) || "检测失败"); loadSources(); });
  }
  window.checkSource = checkSource;
  function editSource(id){
    var s = sourceById(id);
    if (!s) return;
    $("#editSrcId").value = s.id;
    $("#editSrcName").value = s.name || "";
    $("#editSrcBase").value = s.mirror || "";
    $("#editSrcEnabled").checked = s.enabled !== false;
    $("#srcEditCard").style.display = "";
    $("#srcEditCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  window.editSource = editSource;
  function closeSourceEdit(){
    $("#srcEditCard").style.display = "none";
    $("#editSrcId").value = "";
  }
  window.closeSourceEdit = closeSourceEdit;
  function saveSourceEdit(){
    var id = $("#editSrcId").value;
    if (!id) return;
    var payload = {
      id: id,
      name: $("#editSrcName").value.trim(),
      baseUrl: $("#editSrcBase").value.trim(),
      enabled: $("#editSrcEnabled").checked
    };
    toast("正在保存…");
    postJson(API + "/sources/update", payload).then(function(d){
      if (!d || !d.ok) { toast((d && d.error) || "保存失败"); return; }
      toast("已保存");
      closeSourceEdit();
      loadSources();
    }).catch(function(e){ toast((e && e.message) || "保存失败"); });
  }
  window.saveSourceEdit = saveSourceEdit;
  function deleteSource(){
    var id = $("#editSrcId").value;
    if (!id) return;
    if (!window.confirm("删除这个站源？已经装了的 App 不会自动卸载，只是以后不再更新。")) return;
    postJson(API + "/sources/delete", { id: id }).then(function(d){
      if (!d || !d.ok) { toast("删除失败"); return; }
      toast("已删除");
      closeSourceEdit();
      loadSources();
    }).catch(function(e){ toast((e && e.message) || "删除失败"); });
  }
  window.deleteSource = deleteSource;

  // ===== 评论 =====
  var comments = [];
  function loadComments(){
    j(API+"/comments?limit=500").then(function(list){
      comments = list || [];
      $("#commentCount").textContent = "共 " + comments.length + " 条";
      renderComments();
    });
  }
  window.loadComments = loadComments;
  function renderComments(){
    var q = ($("#commentSearch").value || "").toLowerCase();
    var rows = comments.filter(function(c){
      if (!q) return true;
      return (c.drama+" "+c.name+" "+c.text).toLowerCase().indexOf(q) >= 0;
    }).map(function(c){
      return "<tr><td class='mono'>"+esc(c.drama)+"</td><td>"+esc(c.name)+"</td><td>"+esc(c.text)+"</td><td class='mono'>"+esc(fmtTime(c.at))+"</td><td><div class='row-actions'><button class='del' data-drama='"+esc(c.drama)+"' data-id='"+esc(c.id)+"'>删除</button></div></td></tr>";
    }).join("");
    $("#commentRows").innerHTML = rows || '<tr><td colspan="5" class="empty">还没有评论</td></tr>';
  }
  window.renderComments = renderComments;
  document.addEventListener("click", function(e){
    var b = e.target.closest("[data-drama]");
    if (!b) return;
    if (!confirm("确定删除这条评论？")) return;
    j(API+"/comments/delete", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({drama:b.getAttribute("data-drama"),id:b.getAttribute("data-id")})})
      .then(function(){ toast("已删除"); loadComments(); })
      .catch(function(){ toast("删除失败"); });
  });

  // ===== 热门 =====
  function loadTop(){
    j(API+"/top").then(function(list){
      $("#topRows").innerHTML = (list||[]).map(function(x){
        return "<tr><td class='mono'>"+esc(x.id)+"</td><td>"+esc(x.likes)+"</td><td>"+esc(x.comments)+"</td></tr>";
      }).join("") || '<tr><td colspan="3" class="empty">还没有点赞或评论</td></tr>';
    });
  }
  window.loadTop = loadTop;

  // ===== 设备 =====
  var devices = [];
  function loadDevices(){
    j(API+"/devices").then(function(list){
      devices = list || [];
      $("#deviceTotal").textContent = "设备总数 " + devices.length;
      renderDevices();
    });
  }
  window.loadDevices = loadDevices;
  function renderDevices(){
    var q = ($("#deviceSearch").value || "").toLowerCase();
    var rows = devices.filter(function(d){ return !q || String(d.id).toLowerCase().indexOf(q)>=0; }).map(function(d){
      return "<tr><td class='mono'>"+esc(d.index)+"</td><td class='mono'>"+esc(d.id)+"</td></tr>";
    }).join("");
    $("#deviceRows").innerHTML = rows || '<tr><td colspan="2" class="empty">还没有设备上报</td></tr>';
  }
  window.renderDevices = renderDevices;

  // ===== 版本 =====
  function loadVersions(){
    if (dashCache && dashCache.versions) renderVersions(dashCache.versions);
    j(API+"/overview").then(function(d){ dashCache=d; renderVersions(d.versions||[]); });
  }
  window.loadVersions = loadVersions;
  function renderVersions(list){
    $("#versionRows").innerHTML = (list||[]).map(function(v){ return "<tr><td>"+esc(v.version)+"</td><td>"+esc(v.count)+"</td></tr>"; }).join("") || '<tr><td colspan="2" class="empty">还没有版本数据</td></tr>';
    $("#versionRows2").innerHTML = (list||[]).map(function(v){ return "<tr><td>"+esc(v.version)+"</td><td>"+esc(v.count)+"</td></tr>"; }).join("") || '<tr><td colspan="2" class="empty">还没有版本数据</td></tr>';
  }

  // ===== 配置 =====
  function loadConfig(){
    j(API+"/config").then(function(c){
      $("#cf_notice").value = c.notice || "";
      $("#cf_defaultSource").value = c.defaultSource || "";
      $("#cf_hiddenSources").value = Array.isArray(c.hiddenSources) ? c.hiddenSources.join(",") : "";
      $("#cf_minVersion").value = c.minVersion || "";
      $("#cf_latestVersion").value = c.latestVersion || "";
      $("#cf_updateUrl").value = c.updateUrl || "";
      $("#cf_commentsOpen").checked = c.commentsOpen !== false;
      $("#cf_forceUpdate").checked = c.forceUpdate === true;
      $("#apiHint").textContent = "GET /ds/config → " + JSON.stringify({notice:c.notice||"",defaultSource:c.defaultSource||"",latestVersion:c.latestVersion||""});
    });
  }
  window.loadConfig = loadConfig;
  function saveConfig(){
    var body = {
      notice: $("#cf_notice").value.trim(),
      defaultSource: $("#cf_defaultSource").value.trim(),
      hiddenSources: $("#cf_hiddenSources").value.split(",").map(function(s){return s.trim();}).filter(Boolean),
      minVersion: $("#cf_minVersion").value.trim(),
      latestVersion: $("#cf_latestVersion").value.trim(),
      updateUrl: $("#cf_updateUrl").value.trim(),
      commentsOpen: $("#cf_commentsOpen").checked,
      forceUpdate: $("#cf_forceUpdate").checked
    };
    j(API+"/config", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)})
      .then(function(){ toast("已保存 " + fmtTime(Date.now())); loadConfig(); })
      .catch(function(){ toast("没存上"); });
  }
  window.saveConfig = saveConfig;

  // ===== 系统 =====
  function loadSystem(){
    j(API+"/system").then(function(s){
      var rows = [
        ["服务", s.service], ["Node", s.node], ["运行时长", s.uptime], ["端口", s.port],
        ["data.json", s.data], ["stats.json", s.stats], ["config.json", s.config], ["sessions.json", s.sessions]
      ];
      $("#systemRows").innerHTML = rows.map(function(r){ return "<tr><td style='width:160px;color:#656d76'>"+esc(r[0])+"</td><td class='mono'>"+esc(r[1])+"</td></tr>"; }).join("");
    });
  }
  window.loadSystem = loadSystem;

  function loadPage(){ show(current); }
  window.loadPage = loadPage;

  // 启动
  renderNav();
  var startId = (location.hash||"").replace("#","");
  if (NAV.some(function(n){return n.id===startId;})) show(startId); else show("dashboard");
  window.addEventListener("hashchange", function(){
    var id=(location.hash||"").replace("#","");
    if (NAV.some(function(n){return n.id===id;}) && id!==current) show(id);
  });
  setInterval(function(){ if(current==="dashboard") loadDashboard(); }, 300000);
})();
</script>
</body></html>`;
}

/* ===================== 路由 ===================== */
const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    json(res, 204, {});
    return;
  }
  const url = new URL(req.url, "http://127.0.0.1");
  let pathname = url.pathname;
  if (pathname === "/ds") pathname = "/";
  else if (pathname.startsWith("/ds/")) pathname = pathname.slice(3);

  if (pathname === "/health") {
    json(res, 200, { ok: true, dramas: Object.keys(store.likes).length });
    return;
  }

  // 公开：客户端配置
  if (pathname === "/config") {
    json(res, 200, config);
    return;
  }

  // 公开：启动/行为上报
  if (pathname === "/event" && req.method === "POST") {
    const body = (await readBody(req)) || {};
    const device = String(body.device || req.headers["x-device-id"] || "");
    touchDevice(device);
    const version = String(body.version || "").trim().slice(0, 32);
    if (version) {
      stats.versions[version] = (stats.versions[version] || 0) + 1;
      saveStats();
    }
    bump(today(), "launch");
    const kind = String(body.kind || "").slice(0, 20);
    if (kind) bump(today(), kind);
    json(res, 200, { ok: true });
    return;
  }

  // 公开：首页广告（只返回当前生效的）
  if (pathname === "/ads" && req.method === "GET") {
    const slot = String(url.searchParams.get("slot") || "home").slice(0, 30);
    const items = ads.ads
      .filter((a) => a.slot === slot && adActive(a))
      .sort((a, b) => (b.weight || 0) - (a.weight || 0) || (b.createdAt || 0) - (a.createdAt || 0))
      .map((a) => ({
        id: a.id,
        title: a.title || "",
        image: a.image || "",
        link: a.link || "",
        advertiser: a.advertiser || "",
      }));
    json(res, 200, { items: items });
    return;
  }
  if (pathname === "/ads/click" && req.method === "POST") {
    const body = (await readBody(req)) || {};
    const id = String(body.id || "").slice(0, 40);
    const ad = ads.ads.filter((a) => a.id === id)[0];
    if (ad) {
      ad.clicks = (ad.clicks || 0) + 1;
      saveAds();
      bump(today(), "adclick");
    }
    json(res, 200, { ok: true });
    return;
  }

  // 公开：站源列表（App 启动时拉；关闭的也返回，App 会停用）
  if (pathname === "/sources" && req.method === "GET") {
    json(res, 200, {
      format: 1,
      updatedAt: sourcesStore.updatedAt || 0,
      sources: sourcesStore.sources.map(publicSource),
    });
    return;
  }

  // 公开：生成的站源模块包
  const moduleMatch = pathname.match(/^\/modules\/([^/]+)\.zip$/);
  if (moduleMatch && req.method === "GET") {
    const file = decodeURIComponent(moduleMatch[1]);
    const source = sourcesStore.sources.filter((s) => !s.builtin && s.id + "-" + sourceVersion(s) === file)[0];
    if (!source) {
      json(res, 404, { error: "not found" });
      return;
    }
    let zip;
    try {
      zip = sourceZip(source);
    } catch (e) {
      json(res, 500, { error: e.message });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Length": zip.length,
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(zip);
    return;
  }

  // 后台
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    if (pathname === "/admin/logout") {
      const token = cookieValue(req, "hb_admin");
      if (token) {
        delete sessions[token];
        saveSessions();
      }
      res.writeHead(302, {
        Location: "/ds/admin",
        "Set-Cookie": "hb_admin=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
      });
      res.end();
      return;
    }
    if (pathname === "/admin/login" && req.method === "POST") {
      const raw = await readText(req);
      const params = new URLSearchParams(raw || "");
      const user = String(params.get("user") || "").trim();
      const pass = String(params.get("password") || "");
      if (user === (admin.user || "admin") && pass === admin.password) {
        const token = newSession();
        res.writeHead(302, {
          Location: "/ds/admin",
          "Set-Cookie": "hb_admin=" + token + "; Path=/; Max-Age=" + Math.floor(SESSION_TTL / 1000) + "; HttpOnly; Secure; SameSite=Lax",
        });
        res.end();
        return;
      }
      html(res, 200, loginPage("账号或密码不对，再试一次"));
      return;
    }
    if (!authed(req)) {
      html(res, 200, loginPage(""));
      return;
    }
    if (pathname === "/admin") {
      html(res, 200, adminPage());
      return;
    }
    if (pathname === "/admin/api/stats") {
      json(res, 200, Object.assign(overview(), {
        top: topDramas().slice(0, 20),
        recent: collectComments(20),
      }));
      return;
    }
    if (pathname === "/admin/api/overview") {
      json(res, 200, overview());
      return;
    }
    if (pathname === "/admin/api/comments") {
      const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get("limit") || "500", 10) || 500));
      json(res, 200, collectComments(limit));
      return;
    }
    if (pathname === "/admin/api/comments/delete" && req.method === "POST") {
      const body = (await readBody(req)) || {};
      const drama = String(body.drama || "");
      const id = String(body.id || "");
      const list = store.comments[drama];
      if (!list || !id) {
        json(res, 400, { error: "参数不对" });
        return;
      }
      const index = list.findIndex((item) => item.id === id);
      if (index < 0) {
        json(res, 404, { error: "没找到这条评论" });
        return;
      }
      list.splice(index, 1);
      if (list.length === 0) delete store.comments[drama];
      saveData();
      json(res, 200, { ok: true });
      return;
    }
    if (pathname === "/admin/api/ads" && req.method === "GET") {
      json(res, 200, { advertisers: ads.advertisers, ads: ads.ads });
      return;
    }
    if (pathname === "/admin/api/ads/save" && req.method === "POST") {
      const body = (await readBody(req)) || {};
      const raw = body.ad || body;
      const id = String(raw.id || "").trim().slice(0, 40) || crypto.randomBytes(6).toString("hex");
      let ad = ads.ads.filter((a) => a.id === id)[0];
      if (!ad) {
        ad = { id: id, slot: "home", createdAt: Date.now(), clicks: 0 };
        ads.ads.push(ad);
      }
      ad.title = String(raw.title || "").slice(0, 60);
      ad.image = String(raw.image || "").slice(0, 500);
      ad.link = String(raw.link || "").slice(0, 500);
      ad.advertiser = String(raw.advertiser || "").slice(0, 40);
      ad.weight = Number(raw.weight) || 0;
      ad.enabled = raw.enabled !== false;
      ad.startAt = raw.startAt ? Number(raw.startAt) : 0;
      ad.endAt = raw.endAt ? Number(raw.endAt) : 0;
      saveAds();
      json(res, 200, { ok: true, ad: ad });
      return;
    }
    if (pathname === "/admin/api/ads/delete" && req.method === "POST") {
      const body = (await readBody(req)) || {};
      const id = String(body.id || "");
      ads.ads = ads.ads.filter((a) => a.id !== id);
      saveAds();
      json(res, 200, { ok: true });
      return;
    }
    if (pathname === "/admin/api/top") {
      json(res, 200, topDramas());
      return;
    }
    if (pathname === "/admin/api/devices") {
      json(res, 200, devicesList(500));
      return;
    }
    if (pathname === "/admin/api/config") {
      if (req.method === "GET") {
        json(res, 200, config);
        return;
      }
      const body = (await readBody(req)) || {};
      config = Object.assign({}, config, body);
      writeJson(CONFIG_FILE, config);
      json(res, 200, { ok: true, config: config });
      return;
    }
    if (pathname === "/admin/api/sources" && req.method === "GET") {
      json(res, 200, { updatedAt: sourcesStore.updatedAt || 0, sources: sourcesStore.sources.map(adminSource) });
      return;
    }
    if (pathname === "/admin/api/sources/probe" && req.method === "POST") {
      const body = (await readBody(req)) || {};
      const probe = await probeSite(String(body.url || ""));
      json(res, 200, probe);
      return;
    }
    if (pathname === "/admin/api/sources/add" && req.method === "POST") {
      const body = (await readBody(req)) || {};
      const probe = await probeSite(String(body.url || ""));
      if (!probe.ok) {
        json(res, 400, { ok: false, error: probe.error || "识别失败" });
        return;
      }
      const seed = probe.seed;
      const duplicated = sourcesStore.sources.filter((s) => s.baseUrl === seed.baseUrl || s.apiUrl === seed.apiUrl)[0];
      if (duplicated) {
        json(res, 409, { ok: false, error: "这个站已经加过了：" + duplicated.name });
        return;
      }
      const source = {
        id: newSourceId(),
        name: String(body.name || seed.name || seed.host || "新站源").trim().slice(0, 30) || "新站源",
        baseUrl: seed.baseUrl,
        apiUrl: seed.apiUrl,
        kind: seed.kind,
        enabled: true,
        adult: body.adult === true,
        revision: 1,
        status: "ok",
        error: "",
        total: seed.total || 0,
        checkedAt: Date.now(),
        createdAt: Date.now(),
      };
      sourcesStore.sources.unshift(source);
      sourcesStore.updatedAt = Date.now();
      saveSourcesNow();
      json(res, 200, { ok: true, source: adminSource(source) });
      return;
    }
    if (pathname === "/admin/api/sources/update" && req.method === "POST") {
      const body = (await readBody(req)) || {};
      const source = findSource(String(body.id || ""));
      if (!source) {
        json(res, 404, { ok: false, error: "没找到这个站源" });
        return;
      }
      if (source.builtin) {
        if (body.enabled !== undefined) source.enabled = body.enabled === true;
        sourcesStore.updatedAt = Date.now();
        saveSourcesNow();
        json(res, 200, { ok: true, source: adminSource(source) });
        return;
      }
      let regenerate = false;
      if (body.name !== undefined) {
        const name = String(body.name || "").trim().slice(0, 30);
        if (name && name !== source.name) {
          source.name = name;
          regenerate = true;
        }
      }
      if (body.baseUrl !== undefined) {
        const nextUrl = String(body.baseUrl || "").trim();
        if (nextUrl && hostOf(nextUrl) !== hostOf(source.baseUrl)) {
          const probe = await probeSite(nextUrl);
          if (!probe.ok) {
            json(res, 400, { ok: false, error: probe.error || "新镜像识别失败" });
            return;
          }
          source.baseUrl = probe.seed.baseUrl;
          source.apiUrl = probe.seed.apiUrl;
          source.kind = probe.seed.kind;
          source.total = probe.seed.total || source.total;
          source.status = "ok";
          source.error = "";
          source.checkedAt = Date.now();
          regenerate = true;
        }
      }
      if (body.enabled !== undefined) source.enabled = body.enabled === true;
      if (body.adult !== undefined && (body.adult === true) !== source.adult) {
        source.adult = body.adult === true;
        regenerate = true;
      }
      if (regenerate) source.revision = (parseInt(source.revision, 10) || 1) + 1;
      sourcesStore.updatedAt = Date.now();
      saveSourcesNow();
      json(res, 200, { ok: true, source: adminSource(source) });
      return;
    }
    if (pathname === "/admin/api/sources/check" && req.method === "POST") {
      const body = (await readBody(req)) || {};
      const source = findSource(String(body.id || ""));
      if (!source) {
        json(res, 404, { ok: false, error: "没找到这个站源" });
        return;
      }
      if (source.builtin) {
        json(res, 400, { ok: false, error: "内置站源的代码在 App 里，这里只能开关" });
        return;
      }
      const probe = await probeSite(source.baseUrl);
      source.status = probe.ok ? "ok" : "bad";
      source.error = probe.ok ? "" : (probe.error || "检测失败");
      source.checkedAt = Date.now();
      if (probe.ok) {
        source.total = probe.seed.total || source.total;
        source.apiUrl = probe.seed.apiUrl;
      }
      saveSourcesNow();
      json(res, 200, { ok: true, status: source.status, error: source.error, total: source.total });
      return;
    }
    if (pathname === "/admin/api/sources/delete" && req.method === "POST") {
      const body = (await readBody(req)) || {};
      const id = String(body.id || "");
      const target = findSource(id);
      if (target && target.builtin) {
        json(res, 400, { ok: false, error: "内置站源不能删除，只能关闭" });
        return;
      }
      const before = sourcesStore.sources.length;
      sourcesStore.sources = sourcesStore.sources.filter((s) => s.id !== id);
      if (sourcesStore.sources.length === before) {
        json(res, 404, { ok: false, error: "没找到这个站源" });
        return;
      }
      sourcesStore.updatedAt = Date.now();
      saveSourcesNow();
      json(res, 200, { ok: true });
      return;
    }
    if (pathname === "/admin/api/system") {
      const size = (file) => {
        try {
          return String(fs.statSync(file).size) + " B";
        } catch (e) {
          return "不存在";
        }
      };
      const uptime = process.uptime();
      json(res, 200, {
        service: "drama-social 运行中",
        node: process.version,
        uptime: Math.floor(uptime / 3600) + " 小时 " + Math.floor((uptime % 3600) / 60) + " 分",
        port: String(PORT),
        data: size(DATA_FILE),
        stats: size(STATS_FILE),
        config: size(CONFIG_FILE),
        sessions: size(SESSION_FILE),
      });
      return;
    }
    json(res, 404, { error: "not found" });
    return;
  }

  // 点赞 / 评论
  const stripped = pathname.startsWith("/api/drama/") ? pathname.slice(11) : pathname;
  const route = stripped.match(/^\/([A-Za-z0-9_.:\-]{1,80})\/(comments|like)$/);
  if (!route) {
    json(res, 404, { error: "not found" });
    return;
  }
  const id = route[1];
  const action = route[2];
  const body = req.method === "POST" ? await readBody(req) : {};
  if (body === null) {
    json(res, 413, { error: "内容太长" });
    return;
  }
  const actor = who(req, body);
  if (actor) touchDevice(String(req.headers["x-device-id"] || ""));

  if (action === "like") {
    const list = store.likes[id] || (store.likes[id] = []);
    if (req.method === "GET") {
      json(res, 200, { count: list.length, liked: actor ? list.indexOf(actor) >= 0 : false });
      return;
    }
    if (!actor) {
      json(res, 401, { error: "登录后才能点赞" });
      return;
    }
    const index = list.indexOf(actor);
    if (index >= 0) {
      list.splice(index, 1);
    } else {
      list.push(actor);
      bump(today(), "like");
    }
    saveData();
    json(res, 200, { count: list.length, liked: index < 0 });
    return;
  }

  const list = store.comments[id] || (store.comments[id] = []);
  if (req.method === "GET") {
    json(res, 200, { count: list.length, items: list.slice(-50).reverse() });
    return;
  }
  if (config.commentsOpen === false) {
    json(res, 403, { error: "评论暂时关了" });
    return;
  }
  if (!actor) {
    json(res, 401, { error: "登录后才能评论" });
    return;
  }
  const name = String((body && body.name) || "").trim().slice(0, 24) || "匿名";
  const text = String((body && body.text) || "").trim().slice(0, MAX_COMMENT);
  if (!text) {
    json(res, 400, { error: "说点什么再发" });
    return;
  }
  const item = { id: crypto.randomBytes(6).toString("hex"), name: name, text: text, at: Date.now(), actor: actor };
  list.push(item);
  if (list.length > 500) list.splice(0, list.length - 500);
  bump(today(), "comment");
  saveData();
  json(res, 200, { ok: true, item: item });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("drama-social listening on 127.0.0.1:" + PORT);
});




