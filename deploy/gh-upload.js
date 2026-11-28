#!/usr/bin/env node
/**
 * 鲸语图床 → GitHub + jsDelivr CDN 同步模块
 *
 * 配置：E:\whale\data\github-imagehost.json
 *   {
 *     "user":   "GitHub 用户名",
 *     "repo":   "仓库名（public）",
 *     "branch": "main",
 *     "tokenFile": "E:\\whale\\data\\github-token.txt",
 *     "pathPrefix": "img",          // 仓库里的子目录，可空
 *     "cdn": "jsdelivr"             // jsdelivr | raw
 *   }
 *
 * 用法：
 *   node gh-upload.js --check            → 校验 token / 仓库 / 分支
 *   node gh-upload.js <本地图> [远端名]    → 推一张，打印 jsDelivr 链接
 *   node gh-upload.js --sync             → 把 uploads/ 里没推过的全推上去
 *   node gh-upload.js --list             → 列出已推送记录
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 配置和索引都跟着模块自身走，方便整套拷到服务器：
//   <模块目录>/../data/github-imagehost.json
//   <模块目录>/.gh-index.json
const CONFIG_FILE = process.env.IMAGEHOST_CONFIG || path.join(__dirname, '..', 'data', 'github-imagehost.json');
const STATE_FILE = process.env.IMAGEHOST_STATE || path.join(__dirname, '.gh-index.json');
const UPLOAD_DIR = path.join(__dirname, 'uploads');

// jsDelivr 国内可用镜像，按实测速度排序（2026-11-07 实测 cdn.jsdelivr.net 已连不上）
const CDN_HOSTS = [
  'testingcf.jsdelivr.net',
  'gcore.jsdelivr.net',
  'fastly.jsdelivr.net',
  'cdn.jsdelivr.net',
];

// 探活结果缓存：选第一个能通的
let preferredHost = null;
async function probeCdn(timeoutMs = 4000) {
  for (const h of CDN_HOSTS) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const r = await fetch('https://' + h + '/gh/twitter/twemoji@latest/assets/svg/1f600.svg', { signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok) { preferredHost = h; return h; }
    } catch { /* 下一个 */ }
  }
  preferredHost = CDN_HOSTS[0];
  return preferredHost;
}
function cdnHost() {
  return preferredHost || CDN_HOSTS[0];
}

const API = 'https://api.github.com';

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    throw new Error('还没有配置：' + CONFIG_FILE);
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error('配置不是合法 JSON：' + e.message);
  }
  for (const k of ['user', 'repo', 'tokenFile']) {
    if (!cfg[k]) throw new Error('配置缺字段：' + k);
  }
  if (!fs.existsSync(cfg.tokenFile)) {
    throw new Error('token 文件不存在：' + cfg.tokenFile + '（把 PAT 单独存这个文件里）');
  }
  const token = fs.readFileSync(cfg.tokenFile, 'utf8').replace(/[\s\uFEFF]/g, '');
  if (!token) throw new Error('token 文件是空的：' + cfg.tokenFile);
  return {
    user: String(cfg.user).trim(),
    repo: String(cfg.repo).trim(),
    branch: String(cfg.branch || 'main').trim(),
    token,
    pathPrefix: String(cfg.pathPrefix || '').trim().replace(/^\/+|\/+$/g, ''),
    cdn: String(cfg.cdn || 'jsdelivr').trim(),
    tokenFile: cfg.tokenFile,
  };
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
}

function saveState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), 'utf8');
}

function ghHeaders(cfg) {
  return {
    Authorization: 'Bearer ' + cfg.token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'whale-imagehost',
    'Content-Type': 'application/json',
  };
}

function encodePath(prefix, name) {
  const segs = [];
  if (prefix) segs.push(prefix);
  segs.push(name);
  return segs.map((s) => encodeURIComponent(s).replace(/%2F/gi, '/')).join('/');
}

function cdnUrl(cfg, relPath) {
  const clean = relPath.split('/').map(encodeURIComponent).join('/');
  if (cfg.cdn === 'raw') {
    return 'https://raw.githubusercontent.com/' + cfg.user + '/' + cfg.repo + '/' + cfg.branch + '/' + clean;
  }
  return 'https://' + cdnHost() + '/gh/' + cfg.user + '/' + cfg.repo + '@' + cfg.branch + '/' + clean;
}

function cdnAltUrls(cfg, relPath) {
  const clean = relPath.split('/').map(encodeURIComponent).join('/');
  return CDN_HOSTS.map((h) => 'https://' + h + '/gh/' + cfg.user + '/' + cfg.repo + '@' + cfg.branch + '/' + clean);
}

/** 校验 token / 仓库 / 分支 */
async function check() {
  const cfg = loadConfig();
  const out = { user: cfg.user, repo: cfg.repo, branch: cfg.branch, ok: false };

  const rRepo = await fetch(API + '/repos/' + cfg.user + '/' + cfg.repo, { headers: ghHeaders(cfg) });
  if (rRepo.status === 401) throw new Error('token 无效或已过期（401）');
  if (rRepo.status === 404) throw new Error('仓库不存在或 token 没有权限：' + cfg.user + '/' + cfg.repo + '（404）');
  if (!rRepo.ok) throw new Error('查仓库失败 HTTP ' + rRepo.status + '：' + (await rRepo.text()).slice(0, 200));
  const repo = await rRepo.json();
  out.private = !!repo.private;
  out.defaultBranch = repo.default_branch;

  const rBranch = await fetch(
    API + '/repos/' + cfg.user + '/' + cfg.repo + '/branches/' + encodeURIComponent(cfg.branch),
    { headers: ghHeaders(cfg) }
  );
  out.warn = [];
  if (rBranch.status === 404) {
    // 空仓库还没有任何分支：Contents API 首次 PUT 会自动建分支，不算错
    out.emptyRepo = true;
    out.warn.push('仓库还是空的（没有任何提交）：第一次上传会自动创建 ' + cfg.branch + ' 分支，属正常');
  } else if (!rBranch.ok) {
    throw new Error('查分支失败 HTTP ' + rBranch.status);
  }

  out.ok = true;
  out.cdnHost = await probeCdn();
  if (out.private) out.warn.push('仓库是 private：jsDelivr 只能代理 public 仓库，请把仓库改成 public');
  if (cfg.branch !== repo.default_branch) out.warn.push('分支 ' + cfg.branch + ' 不是默认分支 ' + repo.default_branch + '，jsDelivr 仍可访问但要写全路径');
  return out;
}

/** 推一个 Buffer 上去；返回 { url, rel, existed } */
async function putFile(cfg, buf, name, { sha1 } = {}) {
  const rel = encodePath(cfg.pathPrefix, name);
  const body = {
    message: 'imagehost: ' + name,
    content: buf.toString('base64'),
    branch: cfg.branch,
  };

  let r = await fetch(API + '/repos/' + cfg.user + '/' + cfg.repo + '/contents/' + rel, {
    method: 'PUT',
    headers: ghHeaders(cfg),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000),   // 大图 base64 后几十 MB，20 秒不够用
  });

  if (r.status === 422) {
    // 文件已存在（没带 sha）→ 视为已推送
    const txt = await r.text();
    if (/sha/i.test(txt)) {
      return { url: cdnUrl(cfg, decodeURIComponent(rel)), rel, existed: true };
    }
    throw new Error('GitHub 422：' + txt.slice(0, 300));
  }
  if (r.status === 401) throw new Error('token 无效（401）');
  if (r.status === 403) {
    const txt = await r.text();
    if (/rate limit/i.test(txt)) throw new Error('GitHub API 限流了，等一会儿再试');
    if (/not accessible|resource not accessible/i.test(txt)) throw new Error('token 权限不够：需要 repo（或 contents:write）权限');
    throw new Error('GitHub 403：' + txt.slice(0, 300));
  }
  if (!r.ok) throw new Error('GitHub HTTP ' + r.status + '：' + (await r.text()).slice(0, 300));

  return { url: cdnUrl(cfg, decodeURIComponent(rel)), rel, existed: false };
}

/** 推一张本地文件 */
async function uploadFile(localPath, remoteName) {
  const cfg = loadConfig();
  const abs = path.resolve(localPath);
  if (!fs.existsSync(abs)) throw new Error('本地文件不存在：' + abs);
  const buf = fs.readFileSync(abs);
  if (!buf.length) throw new Error('文件是空的：' + abs);
  if (buf.length > 50 * 1024 * 1024) throw new Error('超过 50MB（jsDelivr 单文件上限）');

  const ext = (path.extname(abs) || '.bin').toLowerCase();
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
  // 默认用内容哈希命名，天然去重
  const name = remoteName || (sha1 + ext);

  const res = await putFile(cfg, buf, name, { sha1 });
  const st = loadState();
  st[name] = { at: Date.now(), size: buf.length, url: res.url, alt: cdnAltUrls(cfg, res.rel), src: abs };
  saveState(st);
  return { ...res, name, size: buf.length, alt: cdnAltUrls(cfg, res.rel) };
}

/** 把 uploads/ 里没推过的全推上去 */
async function syncAll() {
  const cfg = loadConfig();
  const st = loadState();
  const files = fs.readdirSync(UPLOAD_DIR).filter((f) => /^[0-9a-f]{16}\.[a-z0-9]{2,4}$/i.test(f));
  const todo = files.filter((f) => !st[f]);
  const results = { total: files.length, pushed: 0, skipped: files.length - todo.length, failed: [] };

  for (const f of todo) {
    try {
      const r = await uploadFile(path.join(UPLOAD_DIR, f), f);
      results.pushed++;
      console.log('  ✓ ' + f + '  ' + r.url);
    } catch (e) {
      results.failed.push({ file: f, error: String(e.message || e).slice(0, 200) });
      console.log('  ✗ ' + f + '  ' + e.message);
      // 连续失败 3 张就停
      if (results.failed.length >= 3) {
        results.stopped = '连续失败 3 张，先停下来看看配置';
        break;
      }
    }
  }
  return results;
}

// ---------- CLI ----------
if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    try {
      if (!args.length || args[0] === '--help' || args[0] === '-h') {
        console.log('用法:');
        console.log('  node gh-upload.js --check');
        console.log('  node gh-upload.js <本地图> [远端文件名]');
        console.log('  node gh-upload.js --sync');
        console.log('  node gh-upload.js --list');
        process.exit(0);
      }
      if (args[0] === '--check') {
        const r = await check();
        console.log(JSON.stringify(r, null, 2));
        process.exit(r.ok ? 0 : 1);
      }
      if (args[0] === '--sync') {
        const r = await syncAll();
        console.log(JSON.stringify(r, null, 2));
        process.exit(r.failed.length ? 1 : 0);
      }
      if (args[0] === '--list') {
        const st = loadState();
        const items = Object.entries(st).sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
        for (const [name, v] of items.slice(0, 50)) {
          console.log(new Date(v.at).toLocaleString('zh-CN') + '  ' + name + '  ' + v.url);
        }
        console.log('共 ' + items.length + ' 条');
        process.exit(0);
      }
      const r = await uploadFile(args[0], args[1]);
      console.log(JSON.stringify(r, null, 2));
      process.exit(0);
    } catch (e) {
      console.error('✗ ' + (e.message || e));
      process.exit(1);
    }
  })();
}

module.exports = { loadConfig, loadState, saveState, check, putFile, uploadFile, syncAll, cdnUrl, cdnAltUrls, CDN_HOSTS, probeCdn, cdnHost };
