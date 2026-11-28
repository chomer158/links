#!/usr/bin/env node
/**
 * 短链中转站 —— 零依赖。
 *   /            管理页（生成 / 复制 / 删除 / 看点击）
 *   /<code>      302 跳转
 *   /r/<code>    同上（兼容写法）
 *   /new?url=... 直接生成，返回纯文本短链（给脚本用）
 *   /api/links   GET 列表 / POST 新增（JSON: {url, code?, note?}）
 *   /api/links/<code>  DELETE 删除
 *   /health      健康检查
 *
 * 用法：
 *   node server.js                    # 只听 127.0.0.1:8791
 *   node server.js --host 0.0.0.0     # 局域网可访问
 *   node server.js --port 8792
 *   $env:SHORTLINK_TOKEN="xxx"        # 开写保护（也可写 data/config.json {"token":"xxx"}）
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'links.json');
const CFG_FILE = path.join(DATA_DIR, 'config.json');

const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}
const PORT = Number(arg('port', process.env.PORT || 8791));
const HOST = arg('host', '127.0.0.1');
const CFG = (() => { try { return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch { return {}; } })();
const TOKEN = process.env.SHORTLINK_TOKEN || CFG.token || '';
const GH = {
  owner: arg('gh-owner', (CFG.github && CFG.github.owner) || 'chomer158'),
  repo: arg('gh-repo', (CFG.github && CFG.github.repo) || 'links'),
  branch: arg('gh-branch', (CFG.github && CFG.github.branch) || 'main'),
  tokenFile: (CFG.github && CFG.github.tokenFile) || process.env.GITHUB_TOKEN_FILE || 'E:/whale/data/github-token.txt',
  token: process.env.GITHUB_TOKEN || (CFG.github && CFG.github.token) || '',
  auto: !!(CFG.github && CFG.github.autoPublish),
  publicBase: ((CFG.github && CFG.github.publicBase) || '').replace(/\/+$/, ''),
};
// 鲸语图床（GitHub + jsDelivr），传图接口用同一把 token
const IMG = {
  owner: (CFG.imagehost && CFG.imagehost.owner) || 'chomer158',
  repo: (CFG.imagehost && CFG.imagehost.repo) || 'img',
  branch: (CFG.imagehost && CFG.imagehost.branch) || 'main',
  dir: (CFG.imagehost && CFG.imagehost.dir) || 'img',
  cdn: (CFG.imagehost && CFG.imagehost.cdn) || 'testingcf.jsdelivr.net',
};
const GH_STATE_FILE = path.join(DATA_DIR, 'github-state.json');
const ALLOWED_ORIGIN = 'https://chomer158.github.io';
const AUTH = {
  on: !!(CFG.auth && CFG.auth.user && CFG.auth.pass),
  user: (CFG.auth && CFG.auth.user) || '',
  pass: (CFG.auth && CFG.auth.pass) || '',
};

function basicOk(req) {
  if (!AUTH.on) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  let raw = '';
  try { raw = Buffer.from(h.slice(6), 'base64').toString('utf8'); } catch { return false; }
  const i = raw.indexOf(':');
  if (i < 0) return false;
  return raw.slice(0, i) === AUTH.user && raw.slice(i + 1) === AUTH.pass;
}

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const RESERVED = new Set(['api', 'health', 'new', 'r', 'favicon.ico', 'index.html']);

// ---------- 存储 ----------
function ensureDirs() { fs.mkdirSync(DATA_DIR, { recursive: true }); }

function loadDB() {
  try {
    const j = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (Array.isArray(j.links)) return j;
  } catch { /* 首次运行 */ }
  return { links: [] };
}

let db = loadDB();
let saveTimer = null;
function saveDB() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      ensureDirs();
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
      fs.renameSync(tmp, DB_FILE);
    } catch (e) { console.error('[save]', e.message); }
  }, 120);
}

function newCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    let s = '';
    const bytes = crypto.randomBytes(5);
    for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
    if (!db.links.some((l) => l.code === s) && !RESERVED.has(s)) return s;
  }
  return Date.now().toString(36);
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('url 不能为空');
  let u;
  try { u = new URL(s); } catch { throw new Error('不是合法网址：' + s); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只收 http/https');
  if (s.length > 2000) throw new Error('网址太长（>2000）');
  return u.toString();
}

function normalizeCode(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(s)) throw new Error('短码只能用字母/数字/_/-，最多 32 位');
  if (RESERVED.has(s.toLowerCase())) throw new Error('这个短码是保留字：' + s);
  if (db.links.some((l) => l.code.toLowerCase() === s.toLowerCase())) throw new Error('短码已被用掉：' + s);
  return s;
}

function createLink({ url, code, note }) {
  const target = normalizeUrl(url);
  const c = normalizeCode(code) || newCode();
  const item = {
    code: c,
    url: target,
    note: String(note || '').slice(0, 120),
    createdAt: new Date().toISOString(),
    hits: 0,
    lastAt: null,
  };
  db.links.unshift(item);
  saveDB();
  return item;
}

// ---------- GitHub Pages 中转 ----------
function ghToken() {
  if (GH.token) return GH.token;
  try { return fs.readFileSync(GH.tokenFile, 'utf8').trim(); } catch { return ''; }
}

async function gh(apiPath, opts = {}) {
  const token = ghToken();
  if (!token) throw new Error('读不到 GitHub token（' + GH.tokenFile + '）');
  const res = await fetch('https://api.github.com' + apiPath, {
    method: opts.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'whale-shortlink',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { status: res.status, ok: res.ok, json, text };
}

function ghState() {
  try { return JSON.parse(fs.readFileSync(GH_STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveGhState(s) {
  try { fs.writeFileSync(GH_STATE_FILE, JSON.stringify(s, null, 2), 'utf8'); } catch {}
}
function pagesUrl() { return `https://${GH.owner}.github.io/${GH.repo}/`; }

async function ensureRepo() {
  const r = await gh(`/repos/${GH.owner}/${GH.repo}`);
  if (r.ok) return false;
  if (r.status !== 404) throw new Error(`查仓库失败 ${r.status}：${(r.json && r.json.message) || r.text}`);
  const c = await gh('/user/repos', {
    method: 'POST',
    body: { name: GH.repo, private: false, auto_init: true, description: '短链中转（GitHub Pages）' },
  });
  if (!c.ok) throw new Error(`建仓库失败 ${c.status}：${(c.json && c.json.message) || c.text}`);
  await new Promise((r2) => setTimeout(r2, 2500));
  return true;
}

async function ensurePages() {
  const r = await gh(`/repos/${GH.owner}/${GH.repo}/pages`);
  if (r.ok) return false;
  if (r.status !== 404) throw new Error(`查 Pages 失败 ${r.status}`);
  const c = await gh(`/repos/${GH.owner}/${GH.repo}/pages`, {
    method: 'POST',
    body: { source: { branch: GH.branch, path: '/' } },
  });
  if (!c.ok && c.status !== 409) throw new Error(`开 Pages 失败 ${c.status}：${(c.json && c.json.message) || c.text}`);
  return true;
}

async function putFile(filePath, content, message) {
  const api = `/repos/${GH.owner}/${GH.repo}/contents/${filePath}`;
  let sha = null;
  const cur = await gh(`${api}?ref=${encodeURIComponent(GH.branch)}`);
  if (cur.ok && cur.json && cur.json.sha) sha = cur.json.sha;
  const body = { message, content: Buffer.from(content, 'utf8').toString('base64'), branch: GH.branch };
  if (sha) body.sha = sha;
  const r = await gh(api, { method: 'PUT', body });
  if (!r.ok) throw new Error(`上传 ${filePath} 失败 ${r.status}：${(r.json && r.json.message) || r.text}`);
  return r.json;
}

async function publishToGithub() {
  const repoCreated = await ensureRepo();
  const pagesCreated = await ensurePages();
  const links = db.links.map((l) => ({ code: l.code, url: l.url, note: l.note || '' }));
  const data = {
    updatedAt: new Date().toISOString(),
    repo: `${GH.owner}/${GH.repo}`,
    site: pagesUrl(),
    base: GH.publicBase || pagesUrl(),
    links: Object.fromEntries(links.map((l, i) => [l.code, { url: l.url, note: l.note, at: (db.links[i] && db.links[i].createdAt) || null }])),
  };
  const staticDir = path.join(ROOT, 'static');
  const files = [];
  (function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else files.push(r);
    }
  })(staticDir, '');
  const t = Date.now().toString(36);
  const entries = [['links.json', JSON.stringify(data, null, 2)]];
  for (const f of files) entries.push([f, fs.readFileSync(path.join(staticDir, f), 'utf8')]);

  // 一次 commit 推完，别一个文件一次构建（否则 Pages 会排队构建、还会互相踩）
  const repoApi = `/repos/${GH.owner}/${GH.repo}`;
  const tree = [];
  for (const [p, content] of entries) {
    const b = await gh(`${repoApi}/git/blobs`, { method: 'POST', body: { content, encoding: 'utf8' } });
    if (!b.ok) throw new Error(`上传 blob ${p} 失败 ${b.status}`);
    tree.push({ path: p, mode: '100644', type: 'blob', sha: b.json.sha });
  }
  const refR = await gh(`${repoApi}/git/ref/heads/${GH.branch}`);
  if (!refR.ok) throw new Error(`读分支失败 ${refR.status}`);

  // 有人同时推（比如 issue 轮询也发布）会出现 non-fast-forward，重读 ref 再来
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const baseSha = refR.json.object.sha;
    const commitR = await gh(`${repoApi}/git/commits/${baseSha}`);
    const baseTree = commitR.json.tree.sha;
    const treeR = await gh(`${repoApi}/git/trees`, { method: 'POST', body: { base_tree: baseTree, tree } });
    if (!treeR.ok) throw new Error(`建 tree 失败 ${treeR.status}：${(treeR.json && treeR.json.message) || ''}`);
    const newCommit = await gh(`${repoApi}/git/commits`, {
      method: 'POST',
      body: { message: `publish (${t}): ${entries.length} files`, tree: treeR.json.sha, parents: [baseSha] },
    });
    if (!newCommit.ok) { lastErr = new Error(`建 commit 失败 ${newCommit.status}`); break; }
    const upd = await gh(`${repoApi}/git/refs/heads/${GH.branch}`, { method: 'PATCH', body: { sha: newCommit.json.sha } });
    if (upd.ok) { lastErr = null; break; }
    lastErr = new Error(`更新分支失败 ${upd.status}：${(upd.json && upd.json.message) || ''}`);
    // 分支被别人推过：重读最新 ref 再试
    const again = await gh(`${repoApi}/git/ref/heads/${GH.branch}`);
    if (again.ok) refR.json = again.json;
    await new Promise((r) => setTimeout(r, 800));
  }
  if (lastErr) throw lastErr;
  const state = {
    at: new Date().toISOString(),
    count: links.length,
    pagesUrl: pagesUrl(),
    repo: `${GH.owner}/${GH.repo}`,
    branch: GH.branch,
    repoCreated,
    pagesCreated,
  };
  saveGhState(state);
  return state;
}

function autoPublish() {
  if (!GH.auto) return;
  publishToGithub().catch((e) => console.error('[github] 自动发布失败：', e.message));
}

// ---------- 从 GitHub issue 收「加短链」申请 ----------
const ISSUE_STATE_FILE = path.join(DATA_DIR, 'issue-sync.json');

function issueState() {
  try {
    const s = JSON.parse(fs.readFileSync(ISSUE_STATE_FILE, 'utf8'));
    if (s && typeof s === 'object' && s.processed) return s;
  } catch { /* 首次 */ }
  return { processed: {} };
}
function saveIssueState(s) {
  try { fs.writeFileSync(ISSUE_STATE_FILE, JSON.stringify(s, null, 2), 'utf8'); } catch {}
}

function applyLinkRequest(req, action) {
  const code = String(req.code || '').trim();
  const act = String(action || 'add').toLowerCase();
  if (act === 'add') {
    const item = createLink(req);
    return { code: item.code, url: item.url, action: 'add' };
  }
  if (!code) throw new Error('要填短码');
  const idx = db.links.findIndex((l) => l.code.toLowerCase() === code.toLowerCase());
  if (idx < 0) throw new Error('没有 /' + code + ' 这个短码');
  const cur = db.links[idx];
  if (act === 'delete') {
    db.links.splice(idx, 1);
    saveDB();
    return { code: cur.code, url: cur.url, action: 'delete' };
  }
  if (act === 'update') {
    const url = req.url ? normalizeUrl(req.url) : cur.url;
    const note = req.note === undefined ? cur.note : String(req.note).slice(0, 120);
    cur.url = url;
    cur.note = note;
    cur.updatedAt = new Date().toISOString();
    saveDB();
    return { code: cur.code, url, action: 'update' };
  }
  if (act === 'rotate') {
    // 换一个随机短码，旧码立刻失效
    db.links.splice(idx, 1);
    const fresh = newCode();
    const item = {
      code: fresh,
      url: cur.url,
      note: cur.note,
      createdAt: cur.createdAt,
      hits: cur.hits || 0,
      lastAt: cur.lastAt || null,
      rotatedFrom: cur.code,
      rotatedAt: new Date().toISOString(),
    };
    db.links.unshift(item);
    saveDB();
    return { code: fresh, url: item.url, action: 'rotate', oldCode: cur.code };
  }
  throw new Error('不认识的操作：' + act);
}

async function syncIssues() {
  if (!ghToken()) return { ok: false, error: '没有 GitHub token' };
  const st = issueState();
  const r = await gh(`/repos/${GH.owner}/${GH.repo}/issues?state=open&per_page=50`);
  if (!r.ok) return { ok: false, error: `拉 issue 失败 ${r.status}` };
  const list = Array.isArray(r.json) ? r.json : [];
  const todo = list
    .filter((i) => !i.pull_request && /^\[(add|link|update|delete)\]/i.test(String(i.title || '').trim()))
    .sort((a, b) => a.number - b.number); // 按开单顺序执行，别让删先于改
  const out = [];
  let changed = false;

  for (const it of todo) {
    if (st.processed[it.number]) {
      out.push({ number: it.number, status: st.processed[it.number].status, skipped: true });
      continue;
    }
    const login = (it.user && it.user.login) || '';
    if (login !== GH.owner) {
      st.processed[it.number] = { status: 'rejected', at: new Date().toISOString() };
      saveIssueState(st);
      out.push({ number: it.number, status: 'rejected', who: login });
      continue;
    }
    try {
      const m = String(it.body || '').match(/```json\s*([\s\S]*?)```/);
      if (!m) throw new Error('没找到 ```json 代码块');
      const req = JSON.parse(m[1].trim());
      const mTitle = String(it.title || '').trim().match(/^\[(add|link|update|delete)\]/i);
      const prefix = mTitle ? mTitle[1].toLowerCase() : '';
      const action = prefix === 'update' || prefix === 'delete' ? prefix : String(req.action || 'add').toLowerCase();
      const item = applyLinkRequest(req, action);
      changed = true;
      out.push({ number: it.number, status: item.action, code: item.code });
      const label = item.action === 'delete' ? '删掉了 ✅' : item.action === 'update' ? '改好了 ✅' : item.action === 'rotate' ? '换好了 ✅' : '加好了 ✅';
      const lines = [label, '', '- 短码：/' + item.code];
      if (item.action === 'rotate') lines.push('- 旧短码 /' + item.oldCode + ' 已失效');
      if (item.action !== 'delete') lines.push('- 目标：' + item.url);
      lines.push('', 'Pages 大约 1 分钟生效。');
      await gh(`/repos/${GH.owner}/${GH.repo}/issues/${it.number}/comments`, {
        method: 'POST',
        body: { body: lines.join('\n') },
      });
      await gh(`/repos/${GH.owner}/${GH.repo}/issues/${it.number}`, { method: 'PATCH', body: { state: 'closed' } });
      st.processed[it.number] = { status: item.action, code: item.code, at: new Date().toISOString() };
    } catch (e) {
      out.push({ number: it.number, status: 'error', error: e.message });
      st.processed[it.number] = { status: 'error', error: e.message, at: new Date().toISOString() };
      await gh(`/repos/${GH.owner}/${GH.repo}/issues/${it.number}/comments`, {
        method: 'POST',
        body: { body: `没加成：${e.message}\n\n改一下重新开一个申请，或者到本机管理台加。` },
      }).catch(() => {});
    }
    saveIssueState(st);
  }

  if (changed) await publishToGithub();
  return { ok: true, scanned: todo.length, results: out };
}

let issueTimer = null;
function startIssueSync() {
  if (issueTimer || !ghToken()) return;
  issueTimer = setInterval(() => {
    syncIssues()
      .then((r) => {
        const done = (r.results || []).filter((x) => !x.skipped);
        if (done.length) console.log('[issues]', JSON.stringify(done));
      })
      .catch((e) => console.error('[issues] 轮询失败：', e.message));
  }, 120 * 1000);
  setTimeout(() => syncIssues().catch(() => {}), 8000);
}


// ---------- 个人中心：改密码 ----------
function sha256Hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function changePassword(current, next) {
  if (!AUTH.on) throw new Error('现在没开登录（config.json 的 auth 为空）');
  if (String(current || '') !== AUTH.pass) throw new Error('当前密码不对');
  const np = String(next || '');
  if (np.length < 6) throw new Error('新密码至少 6 位');
  if (np === AUTH.pass) throw new Error('新旧密码一样，没改');

  AUTH.pass = np;
  CFG.auth = CFG.auth || {};
  CFG.auth.user = AUTH.user;
  CFG.auth.pass = np;
  try {
    fs.writeFileSync(CFG_FILE, JSON.stringify(CFG, null, 2), 'utf8');
  } catch (e) {
    throw new Error('写 config.json 失败：' + e.message);
  }

  // 同步网页管理页里的哈希，Pages 那边也换新密码
  const hash = sha256Hex(AUTH.user + ':' + np);
  try {
    const f = path.join(ROOT, 'static', 'new.html');
    const s = fs.readFileSync(f, 'utf8');
    const out = s.replace(/var AUTH_HASH = '[0-9a-f]{64}';/, `var AUTH_HASH = '${hash}';`);
    if (out !== s) fs.writeFileSync(f, out, 'utf8');
  } catch (e) {
    console.error('[account] 同步 new.html 失败：', e.message);
  }
  return hash;
}

function renderAccount(req) {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>个人中心 · 短链中转站</title>
<style>
:root{--bg:#0e1117;--card:#161b25;--line:#242b38;--fg:#e6e9ef;--dim:#8b93a7;--accent:#5b9dff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
.wrap{max-width:520px;margin:0 auto;padding:36px 20px 60px}
h1{font-size:20px;margin:0 0 4px}
.sub{color:var(--dim);font-size:12.5px;margin-bottom:22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px}
label{display:block;font-size:13px;color:var(--dim);margin-bottom:12px}
input{display:block;width:100%;margin-top:6px;background:#0d131d;border:1px solid var(--line);border-radius:10px;color:var(--fg);padding:10px 13px;font:inherit}
input:focus{outline:none;border-color:var(--accent)}
button{background:var(--accent);color:#06101f;border:0;border-radius:10px;padding:10px 16px;font:inherit;font-weight:600;cursor:pointer}
button:disabled{opacity:.6;cursor:default}
.msg{min-height:20px;font-size:13px;margin-top:10px}
.msg.ok{color:#7ee0c0}
.msg.bad{color:#ff8a8a}
.back{display:inline-block;margin-top:18px;color:var(--dim);font-size:12.5px;text-decoration:none}
.back:hover{color:var(--accent)}
</style></head><body><div class="wrap">
  <h1>个人中心</h1>
  <div class="sub">改这套账号的密码：短链管理台（本机浏览器官网登录）和网页管理页都用它。幻想乐园后台是另一台服务器上的独立账号，改那边得单独改。</div>
  <div class="card">
    <label>当前密码<input id="cur" type="password" autocomplete="current-password"></label>
    <label>新密码（至少 6 位）<input id="np" type="password" autocomplete="new-password"></label>
    <label>再输一次<input id="np2" type="password" autocomplete="new-password"></label>
    <button id="go" type="button">改密码</button>
    <div class="msg" id="msg"></div>
  </div>
  <a class="back" href="/">← 回管理台</a>
</div>
<script>
var go = document.getElementById('go');
go.addEventListener('click', async function () {
  var cur = document.getElementById('cur').value;
  var np = document.getElementById('np').value;
  var np2 = document.getElementById('np2').value;
  var msg = document.getElementById('msg');
  if (!cur || !np) { msg.className='msg bad'; msg.textContent='三项都要填'; return; }
  if (np !== np2) { msg.className='msg bad'; msg.textContent='两次新密码不一样'; return; }
  go.disabled = true; go.textContent = '处理中…';
  try {
    var r = await fetch('/api/account/password', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ current: cur, next: np }) });
    var j = await r.json();
    if (!r.ok || !j.ok) throw new Error(j.error || '改失败');
    msg.className = 'msg ok';
    msg.textContent = '改好了。网页管理页约 1 分钟后也用新密码；本机这边下次刷新会让浏览器重新登录。';
    document.getElementById('cur').value = ''; document.getElementById('np').value = ''; document.getElementById('np2').value = '';
  } catch (e) {
    msg.className = 'msg bad'; msg.textContent = e.message;
  } finally {
    go.disabled = false; go.textContent = '改密码';
  }
});
</script>
</body></html>`;
}

function baseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || `${HOST}:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(body);
}

function sendJSON(res, status, obj, extra = {}) {
  send(res, status, JSON.stringify(obj, null, 2), { 'Content-Type': 'application/json; charset=utf-8', ...extra });
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体太大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function authorized(url, req) {
  if (!TOKEN) return true;
  const t = url.searchParams.get('token') || req.headers['x-token'] || '';
  return t === TOKEN;
}

function localTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- 页面 ----------
function renderHome(req) {
  const base = baseUrl(req);
  let freshCode = '';
  try { freshCode = new URL(req.url, 'http://x').searchParams.get('new') || ''; } catch { /* ignore */ }
  const publicBase = (GH.publicBase || pagesUrl()).replace(/\/+$/, '');
  const freshLink = freshCode ? `${publicBase}/${freshCode}` : '';
  const rows = db.links
    .map((l) => `        <tr data-code="${esc(l.code)}" data-url="${esc(l.url)}" data-note="${esc(l.note || '')}">
          <td><a class="code" href="/${esc(l.code)}" target="_blank" rel="noreferrer">/${esc(l.code)}</a></td>
          <td class="target" title="${esc(l.url)}"><a href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(l.url)}</a></td>
          <td class="note">${esc(l.note || '')}</td>
          <td class="num">${l.hits || 0}</td>
          <td class="time">${esc(localTime(l.createdAt))}</td>
          <td class="ops">
            <button class="mini" data-act="edit">改</button>
            <button class="mini" data-act="copy">复制</button>
            <button class="mini danger" data-act="del">删</button>
          </td>
        </tr>`)
    .join('\n');
  const totalHits = db.links.reduce((n, l) => n + (l.hits || 0), 0);

  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>短链中转站</title>
<style>
:root{--bg:#0e1117;--card:#161b25;--line:#242b38;--fg:#e6e9ef;--dim:#8b93a7;--accent:#5b9dff;--danger:#ff6b6b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:20px;margin:0 0 4px}
.sub{color:var(--dim);font-size:13px;margin-bottom:22px}
.stats{display:flex;gap:10px;margin-bottom:20px;flex-wrap:wrap}
.pill{background:var(--card);border:1px solid var(--line);border-radius:999px;padding:6px 14px;color:var(--dim);font-size:12.5px}
.pill b{color:var(--fg);font-size:14px;margin-left:4px}
form{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;display:grid;grid-template-columns:2.2fr 1fr 1fr auto;gap:10px;align-items:center}
input{background:#0d1118;border:1px solid var(--line);border-radius:10px;color:var(--fg);padding:10px 12px;font:inherit;min-width:0}
input:focus{outline:none;border-color:var(--accent)}
button{background:var(--accent);color:#07101f;border:0;border-radius:10px;padding:10px 16px;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}
button:hover{filter:brightness(1.08)}
button.mini{background:#1e2635;color:var(--fg);font-weight:500;padding:4px 9px;font-size:12px;border:1px solid var(--line)}
button.mini:hover{border-color:var(--accent)}
button.mini.danger:hover{border-color:var(--danger);color:var(--danger)}
table{width:100%;border-collapse:collapse;margin-top:18px;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
th,td{padding:9px 12px;text-align:left;border-bottom:1px solid var(--line);vertical-align:middle}
th{font-size:12px;color:var(--dim);font-weight:500;background:#131822}
tr:last-child td{border-bottom:0}
td.code a{color:var(--accent);text-decoration:none;font-family:Consolas,monospace}
td.target{max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
td.target a{color:var(--fg);text-decoration:none}
td.target a:hover{color:var(--accent)}
td.note{color:var(--dim);max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
td.num{text-align:right;color:var(--dim)}
td.time{color:var(--dim);font-size:12px;white-space:nowrap}
td.ops{text-align:right;white-space:nowrap}
tr.edit-row td{background:#101722}
.editform{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.editform input{flex:1;min-width:110px;background:#0d1118;border:1px solid var(--line);border-radius:8px;color:var(--fg);padding:8px 10px;font:inherit;min-width:0}
.editform input:focus{outline:none;border-color:var(--accent)}
.ef-msg{color:var(--dim);font-size:12.5px}
.empty{color:var(--dim);text-align:center;padding:26px}
.ghbar{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 14px;margin-bottom:18px;font-size:12.5px;color:var(--dim)}
.ghbar b{color:var(--fg)}
.ih{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 14px;margin-bottom:18px;font-size:12.5px;color:var(--dim)}
.ih b{color:var(--fg)}
.ih a{color:#7ee0c0;font-family:Consolas,ui-monospace,monospace;word-break:break-all}
#ihpick,#ihcopy{background:#1e2635;border:1px solid var(--line);color:var(--fg);font-weight:500;padding:7px 13px;font-size:12.5px;border-radius:10px;cursor:pointer}
#ihpick:hover,#ihcopy:hover{border-color:var(--accent)}
#ghpub{background:#1e2635;border:1px solid var(--line);color:var(--fg);font-weight:500;padding:7px 13px;font-size:12.5px}
#ghpub:hover{border-color:var(--accent)}
.ghacts{display:flex;gap:8px}
#ghsync{background:#1e2635;border:1px solid var(--line);color:var(--fg);font-weight:500;padding:7px 13px;font-size:12.5px;border-radius:10px;cursor:pointer}
#ghsync:hover{border-color:var(--accent)}
.fresh{display:flex;gap:12px;align-items:center;flex-wrap:wrap;background:#0f1d1a;border:1px solid #2b4a44;border-radius:12px;padding:10px 14px;margin-bottom:16px;font-size:13px}
.fresh-l{color:var(--dim)}
.fresh-a a{color:#7ee0c0;font-family:Consolas,ui-monospace,monospace;word-break:break-all}
#toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,20px);background:#1d2534;border:1px solid var(--line);color:var(--fg);padding:9px 16px;border-radius:10px;opacity:0;transition:.18s;pointer-events:none;font-size:13px}
#toast.on{opacity:1;transform:translate(-50%,0)}
@media(max-width:760px){form{grid-template-columns:1fr}td.target{max-width:180px}td.time,th.time{display:none}}
</style></head>
<body><div class="wrap">
  <h1>短链中转站</h1>
  <div class="sub">生成 → 复制 → 发出去。访问 /短码 就跳到目标页。${TOKEN ? '（已开写保护）' : '（仅本机可访问）'}</div>
  <div style="margin:-4px 0 14px"><a href="/account" style="color:var(--accent);font-size:13px;text-decoration:none">个人中心 · 改密码 →</a></div>
  <div class="stats">
    <span class="pill">条目<b>${db.links.length}</b></span>
    <span class="pill">总点击<b>${totalHits}</b></span>
    <span class="pill">服务<b>${esc(HOST)}:${PORT}</b></span>
  </div>
  <div class="ghbar">
    <div>GitHub 中转：<b>${esc(GH.owner)}/${esc(GH.repo)}</b> <span id="ghstat">读取中…</span></div>
    <div class="ghacts">
      <button id="ghsync" type="button">拉取申请</button>
      <button id="ghpub" type="button">发布到 GitHub</button>
    </div>
  </div>
  <div class="ih">
    <div>鲸语图床：传一张图上去，拿 jsDelivr 链接 <span id="ihout"></span></div>
    <div class="ghacts">
      <input type="file" id="ihfile" accept="image/png,image/jpeg,image/webp,image/gif" style="display:none">
      <button id="ihpick" type="button">选择图片</button>
      <button id="ihcopy" type="button" style="display:none">复制链接</button>
    </div>
  </div>
  ${freshLink ? `<div class="fresh">
    <div class="fresh-l">刚建好，已自动发布（线上约 1 分钟生效）：</div>
    <div class="fresh-a"><a href="${esc(freshLink)}" target="_blank" rel="noreferrer">${esc(freshLink)}</a></div>
    <button class="mini" id="copy-fresh" type="button">复制</button>
  </div>` : ''}
  <form id="add">
    <input id="url" placeholder="目标网址 https://..." required autocomplete="off">
    <input id="code" placeholder="短码（可空，自动生成）" autocomplete="off">
    <input id="note" placeholder="备注（可空）" autocomplete="off">
    <button type="submit">生成短链</button>
  </form>
  <table>
    <thead><tr><th>短码</th><th>目标</th><th>备注</th><th class="num">点击</th><th class="time">创建</th><th></th></tr></thead>
    <tbody id="rows">
${rows || '      <tr><td colspan="6" class="empty">还没有短链，上面填一个网址试试</td></tr>'}
    </tbody>
  </table>
</div>
<div id="toast"></div>
<script>
const TOKEN = ${JSON.stringify(TOKEN)};
const PUBLIC = ${JSON.stringify(publicBase)};
const store = 'shortlink-token';
function toast(t){const el=document.getElementById('toast');el.textContent=t;el.classList.add('on');clearTimeout(el._t);el._t=setTimeout(()=>el.classList.remove('on'),1600)}
function withToken(url){return TOKEN ? url + (url.includes('?')?'&':'?') + 'token=' + encodeURIComponent(localStorage.getItem(store)||'') : url}
function ensureToken(){
  if(!TOKEN) return '';
  let t = localStorage.getItem(store);
  if(!t){ t = prompt('这个站开了写保护，输入 token：') || ''; if(t) localStorage.setItem(store, t); }
  return t;
}
document.getElementById('add').addEventListener('submit', async (e) => {
  e.preventDefault();
  ensureToken();
  const body = {
    url: document.getElementById('url').value,
    code: document.getElementById('code').value,
    note: document.getElementById('note').value,
  };
  const r = await fetch(withToken('/api/links'), {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body)});
  const j = await r.json();
  if(!r.ok){ toast(j.error || '生成失败'); return; }
  const pub = PUBLIC + '/' + j.code;
  await navigator.clipboard?.writeText(pub).catch(()=>{});
  toast('好了：' + pub + '（已复制）');
  setTimeout(()=>{ location.href = '/?new=' + encodeURIComponent(j.code); }, 400);
});
const cfBtn = document.getElementById('copy-fresh');
if (cfBtn) cfBtn.addEventListener('click', async () => {
  const a = document.querySelector('.fresh-a a');
  if (!a) return;
  await navigator.clipboard?.writeText(a.textContent).catch(()=>{});
  toast('复制了：' + a.textContent);
});
// 传图到鲸语图床
const ihFile = document.getElementById('ihfile');
const ihOut = document.getElementById('ihout');
const ihCopy = document.getElementById('ihcopy');
let ihUrl = '';
document.getElementById('ihpick').addEventListener('click', () => ihFile.click());
ihFile.addEventListener('change', async () => {
  const f = ihFile.files && ihFile.files[0];
  if (!f) return;
  if (f.size > 20 * 1024 * 1024) { toast('图太大（上限 20MB）'); ihFile.value = ''; return; }
  ihOut.textContent = '上传中…';
  let data;
  try {
    data = await new Promise((ok, bad) => {
      const rd = new FileReader();
      rd.onload = () => ok(rd.result);
      rd.onerror = () => bad(rd.error || new Error('读不了这个文件'));
      rd.readAsDataURL(f);
    });
  } catch (e) { ihOut.textContent = '读取失败：' + e.message; ihFile.value = ''; return; }
  try {
    const r = await fetch('/api/imagehost/upload', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({data})});
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    ihUrl = j.url;
    ihOut.innerHTML = '好了：<a href="' + ihUrl + '" target="_blank" rel="noreferrer">' + ihUrl + '</a>';
    ihCopy.style.display = '';
    await navigator.clipboard?.writeText(ihUrl).catch(()=>{});
    toast(j.created ? '传好了，链接已复制' : '这张图图床里已经有，链接已复制');
  } catch (e) {
    ihOut.textContent = '上传失败：' + e.message;
  } finally { ihFile.value = ''; }
});
ihCopy.addEventListener('click', async () => {
  if (!ihUrl) return;
  await navigator.clipboard?.writeText(ihUrl).catch(()=>{});
  toast('复制好了');
});
document.getElementById('rows').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if(!btn) return;
  const tr = btn.closest('tr');
  const code = tr.dataset.code;
  if(btn.dataset.act === 'copy'){
    const link = PUBLIC + '/' + code;
    await navigator.clipboard?.writeText(link).catch(()=>{});
    toast('复制了：' + link);
  } else if(btn.dataset.act === 'edit'){
    openEdit(tr);
  } else if(btn.dataset.act === 'del'){
    if(!confirm('删掉 /' + code + ' ？')) return;
    ensureToken();
    const r = await fetch(withToken('/api/links/' + encodeURIComponent(code)), {method:'DELETE'});
    if(r.ok){ tr.remove(); toast('删了'); } else { toast('删不掉'); }
  }
});
function openEdit(tr){
  const old = document.querySelector('tr.edit-row');
  if(old) old.remove();
  const code = tr.dataset.code || '';
  const url = tr.dataset.url || '';
  const note = tr.dataset.note || '';
  const q = (s) => String(s).replace(/"/g, '&quot;');
  const er = document.createElement('tr');
  er.className = 'edit-row';
  er.innerHTML = '<td colspan="6"><div class="editform">' +
    '<input class="ef-url" placeholder="目标网址" value="' + q(url) + '">' +
    '<input class="ef-note" placeholder="备注" value="' + q(note) + '">' +
    '<input class="ef-code" placeholder="短码" value="' + q(code) + '">' +
    '<button class="mini" type="button" data-ef="save">保存</button>' +
    '<button class="mini" type="button" data-ef="cancel">取消</button>' +
    '<span class="ef-msg"></span>' +
    '</div></td>';
  tr.after(er);
  const msg = er.querySelector('.ef-msg');
  er.querySelector('[data-ef="cancel"]').onclick = () => er.remove();
  er.querySelector('[data-ef="save"]').onclick = async () => {
    const nu = er.querySelector('.ef-url').value.trim();
    const nn = er.querySelector('.ef-note').value;
    const nc = er.querySelector('.ef-code').value.trim();
    if(!nu){ msg.textContent = '目标网址不能空'; return; }
    msg.textContent = '保存中…';
    ensureToken();
    try{
      const r = await fetch(withToken('/api/links/' + encodeURIComponent(code)), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: nu, note: nn, code: nc })
      });
      const j = await r.json().catch(() => ({}));
      if(!r.ok){ msg.textContent = j.error || ('保存失败 ' + r.status); return; }
      toast('改好了：/' + j.link.code);
      setTimeout(() => location.reload(), 500);
    } catch (err) {
      msg.textContent = '保存失败：' + err.message;
    }
  };
  er.querySelector('.ef-url').focus();
}
async function ghStatus(){
  const el = document.getElementById('ghstat');
  try {
    const s = await (await fetch('/api/github/status')).json();
    if (!s.hasToken) { el.textContent = '（没找到 GitHub token，发布不了）'; return; }
    const when = s.lastPublishedAt
      ? '已发布 ' + s.lastCount + ' 条 · ' + new Date(s.lastPublishedAt).toLocaleString('zh-CN', {hour12:false})
      : '还没发布过';
    el.innerHTML = when + ' · <a href="' + s.pagesUrl + '" target="_blank" rel="noreferrer" style="color:var(--accent)">打开站点</a>';
  } catch { el.textContent = '状态读不到'; }
}
ghStatus();
document.getElementById('ghpub').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true; const old = btn.textContent; btn.textContent = '推送中…';
  try {
    const r = await fetch(withToken('/api/publish'), {method:'POST'});
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || '失败');
    toast('推好了：' + j.pagesUrl + ' （Pages 约 1 分钟生效）');
    setTimeout(() => location.reload(), 1500);
  } catch (err) { toast('发布失败：' + err.message); }
  finally { btn.disabled = false; btn.textContent = old; }
});
document.getElementById('ghsync').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true; const old = btn.textContent; btn.textContent = '拉取中…';
  try {
    const r = await fetch(withToken('/api/github/issues/sync'), {method:'POST'});
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || '失败');
    const added = (j.results || []).filter(x => x.status === 'added').length;
    toast(j.scanned ? ('申请 ' + j.scanned + ' 条，新增 ' + added + ' 条') : '没有待处理的申请');
    if (added) setTimeout(() => location.reload(), 1200);
  } catch (err) { toast('拉取失败：' + err.message); }
  finally { btn.disabled = false; btn.textContent = old; }
});
</script>
</body></html>`;
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = u.pathname;

  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      if (!basicOk(req)) {
        return send(res, 401, '需要登录\n', { 'WWW-Authenticate': 'Basic realm="shortlink", charset="UTF-8"' });
      }
      // /?do=add&url=...&code=...：从网页管理页“在本机直接生成”跳过来，落地即执行
      {
        let q = null;
        try { q = new URL(req.url, 'http://x').searchParams; } catch { /* ignore */ }
        const act = q && q.get('do');
        if (act) {
          try {
            const item = applyLinkRequest(
              { url: q.get('url') || '', code: q.get('code') || '', note: q.get('note') || '' },
              act
            );
            autoPublish();
            return send(res, 302, '', { Location: '/?new=' + encodeURIComponent(item.code) });
          } catch (e) {
            return send(res, 400, '出错了：' + e.message + '\n');
          }
        }
      }
      return send(res, 200, renderHome(req), { 'Content-Type': 'text/html; charset=utf-8' });
    }

    if (p === '/health') {
      return sendJSON(res, 200, { ok: true, links: db.links.length, host: HOST, port: PORT }, {
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      });
    }

    if (p === '/api/links' && req.method === 'GET') {
      const base = baseUrl(req);
      return sendJSON(res, 200, { links: db.links.map((l) => ({ ...l, short: `${base}/${l.code}` })) });
    }

    if (p === '/api/links' && req.method === 'POST') {
      if (!authorized(u, req)) return sendJSON(res, 401, { error: '需要 token' });
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJSON(res, 400, { error: 'JSON 解析失败' }); }
      try {
        const item = createLink(body);
        autoPublish();
        const short = `${baseUrl(req)}/${item.code}`;
        return sendJSON(res, 200, { ok: true, short, ...item });
      } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }

    // 图床接口的跨域预检：https 的图床页在电脑上直连本机 8791
    if (p === '/api/imagehost/upload' && req.method === 'OPTIONS') {
      return send(res, 204, '', {
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'content-type',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
      });
    }

    // 传图到鲸语图床：算内容哈希 → 推 GitHub → 返回 jsDelivr 链接
    if (p === '/api/imagehost/upload' && req.method === 'POST') {
      const ihCors = {
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Allow-Private-Network': 'true',
      };
      let body;
      try { body = JSON.parse((await readBody(req, 45 * 1024 * 1024)) || '{}'); }
      catch { return sendJSON(res, 400, { error: 'JSON 解析失败，或图太大（上限约 30MB）' }, ihCors); }
      const m = /^data:(image\/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(body.data || ''));
      if (!m) return sendJSON(res, 400, { error: '只认 png/jpeg/webp/gif 的图片' }, ihCors);
      const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
      const buf = Buffer.from(m[3].replace(/\s+/g, ''), 'base64');
      if (!buf.length) return sendJSON(res, 400, { error: '图片是空的' }, ihCors);
      if (buf.length > 25 * 1024 * 1024) return sendJSON(res, 413, { error: '图太大了（上限 25MB）' }, ihCors);
      const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16) + '.' + ext;
      const apiPath = `/repos/${IMG.owner}/${IMG.repo}/contents/${IMG.dir}/${name}`;
      try {
        const got = await gh(apiPath);
        let created = false;
        if (got.status !== 200) {
          const put = await gh(apiPath, {
            method: 'PUT',
            body: { message: `upload ${name}`, content: buf.toString('base64'), branch: IMG.branch },
          });
          if (!put.ok) throw new Error(`上传失败 ${put.status}：${(put.json && put.json.message) || ''}`);
          created = true;
        }
        const url = `https://${IMG.cdn}/gh/${IMG.owner}/${IMG.repo}@${IMG.branch}/${IMG.dir}/${name}`;
        return sendJSON(res, 200, { ok: true, url, name, created, bytes: buf.length }, ihCors);
      } catch (e) {
        console.error('[imagehost]', e.message);
        return sendJSON(res, 500, { error: e.message }, ihCors);
      }
    }

    const mDel = p.match(/^\/api\/links\/([A-Za-z0-9_-]{1,32})$/);
    if (mDel && req.method === 'DELETE') {
      if (!authorized(u, req)) return sendJSON(res, 401, { error: '需要 token' });
      const code = mDel[1];
      const idx = db.links.findIndex((l) => l.code === code);
      if (idx < 0) return sendJSON(res, 404, { error: '没有这个短码' });
      db.links.splice(idx, 1);
      saveDB();
      autoPublish();
      return sendJSON(res, 200, { ok: true });
    }

    // 编辑一条：改指向 / 改备注 / 换短码（旧短码立即失效）
    if (mDel && (req.method === 'PATCH' || req.method === 'PUT')) {
      if (!authorized(u, req)) return sendJSON(res, 401, { error: '需要 token' });
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJSON(res, 400, { error: 'JSON 解析失败' }); }
      const code = mDel[1];
      const item = db.links.find((l) => l.code.toLowerCase() === code.toLowerCase());
      if (!item) return sendJSON(res, 404, { error: '没有这个短码' });
      try {
        if (body.url !== undefined) item.url = normalizeUrl(body.url);
        if (body.note !== undefined) item.note = String(body.note || '').slice(0, 120);
        if (body.code !== undefined) {
          const nc = String(body.code || '').trim();
          if (!nc) throw new Error('新短码不能为空');
          if (nc.toLowerCase() !== item.code.toLowerCase()) {
            if (!/^[A-Za-z0-9_-]{1,32}$/.test(nc)) throw new Error('短码只能用字母/数字/_/-，最多 32 位');
            if (RESERVED.has(nc.toLowerCase())) throw new Error('这个短码是保留字：' + nc);
            if (db.links.some((l) => l !== item && l.code.toLowerCase() === nc.toLowerCase())) throw new Error('短码已被用掉：' + nc);
            item.code = nc;
          }
        }
        saveDB();
        autoPublish();
        return sendJSON(res, 200, { ok: true, link: item, short: `${baseUrl(req)}/${item.code}` });
      } catch (e) {
        return sendJSON(res, 400, { error: e.message });
      }
    }

    if (p === '/api/github/status' && req.method === 'GET') {
      const st = ghState();
      return sendJSON(res, 200, {
        repo: `${GH.owner}/${GH.repo}`,
        pagesUrl: st.pagesUrl || pagesUrl(),
        lastPublishedAt: st.at || null,
        lastCount: typeof st.count === 'number' ? st.count : null,
        hasToken: !!ghToken(),
        auto: GH.auto,
      });
    }

    if (p === '/api/publish' && req.method === 'POST') {
      if (!authorized(u, req)) return sendJSON(res, 401, { error: '需要 token' });
      try {
        const st = await publishToGithub();
        return sendJSON(res, 200, { ok: true, ...st });
      } catch (e) {
        console.error('[github] 发布失败：', e.message);
        return sendJSON(res, 500, { error: e.message });
      }
    }

    if (p === '/api/github/issues/sync' && req.method === 'POST') {
      if (!authorized(u, req)) return sendJSON(res, 401, { error: '需要 token' });
      try {
        const r2 = await syncIssues();
        return sendJSON(res, r2.ok ? 200 : 500, r2);
      } catch (e) {
        return sendJSON(res, 500, { error: e.message });
      }
    }

    if (p === '/api/op' && req.method === 'OPTIONS') {
      // 管理页在 github.io，跨域来调本机接口
      return send(res, 204, '', {
        'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'content-type, x-token',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
      });
    }

    if (p === '/api/op' && req.method === 'POST') {
      const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGIN };
      if (!authorized(u, req)) return sendJSON(res, 401, { error: '需要 token' }, cors);
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJSON(res, 400, { error: 'JSON 解析失败' }, cors); }
      try {
        const item = applyLinkRequest(body, body.action);
        let pub = null;
        try { pub = await publishToGithub(); } catch (e) { pub = { error: e.message }; }
        return sendJSON(res, 200, { ok: true, ...item, short: `${GH.publicBase || pagesUrl()}/${item.code}`, publish: pub }, cors);
      } catch (e) {
        return sendJSON(res, 400, { error: e.message }, cors);
      }
    }

    if (p === '/account' && req.method === 'GET') {
      if (!basicOk(req)) {
        return send(res, 401, '需要登录\n', { 'WWW-Authenticate': 'Basic realm="shortlink", charset="UTF-8"' });
      }
      return send(res, 200, renderAccount(req), { 'Content-Type': 'text/html; charset=utf-8' });
    }

    if (p === '/api/account/password' && req.method === 'POST') {
      if (!basicOk(req)) return sendJSON(res, 401, { error: '需要登录' });
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJSON(res, 400, { error: 'JSON 解析失败' }); }
      try {
        const hash = changePassword(body.current, body.next);
        try { await publishToGithub(); } catch (e) { console.error('[account] 发布失败：', e.message); }
        return sendJSON(res, 200, { ok: true, hash });
      } catch (e) {
        return sendJSON(res, 400, { error: e.message });
      }
    }

    if (p === '/new' && req.method === 'GET') {
      if (!authorized(u, req)) return send(res, 401, '需要 token');
      try {
        const item = createLink({
          url: u.searchParams.get('url'),
          code: u.searchParams.get('code'),
          note: u.searchParams.get('note'),
        });
        return send(res, 200, `${baseUrl(req)}/${item.code}\n`);
      } catch (e) { return send(res, 400, e.message + '\n'); }
    }

    // 跳转：/<code> 或 /r/<code>
    const m = p.match(/^\/(?:r\/)?([A-Za-z0-9_-]{1,32})\/?$/);
    if (m) {
      const code = m[1];
      const item = db.links.find((l) => l.code.toLowerCase() === code.toLowerCase());
      if (!item) return send(res, 404, '没有这个短链\n', { 'Content-Type': 'text/plain; charset=utf-8' });
      item.hits = (item.hits || 0) + 1;
      item.lastAt = new Date().toISOString();
      saveDB();
      return send(res, 302, '', { Location: item.url, 'Referrer-Policy': 'no-referrer' });
    }

    return send(res, 404, '没找到\n');
  } catch (e) {
    console.error('[req]', e);
    return send(res, 500, '服务器出错了\n');
  }
});

ensureDirs();
server.listen(PORT, HOST, () => {
  try { fs.writeFileSync(path.join(DATA_DIR, 'server.pid'), String(process.pid), 'utf8'); } catch {}
  console.log(`[shortlink] http://${HOST}:${PORT}  links=${db.links.length}  token=${TOKEN ? 'on' : 'off'}  issue-sync=${ghToken() ? 'on' : 'off'}`);
  startIssueSync();
});

function shutdown(sig) {
  console.log(`[shortlink] ${sig}，收工`);
  try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8'); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
