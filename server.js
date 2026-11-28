'use strict';

/**
 * 神图君作品画廊 · 服务端
 *
 * 零依赖，只用 Node 内置模块（node:http / node:fs / node:https）。
 * 不需要 npm install，拷进目录 `node server.js` 就能跑。
 *
 * 为什么服务端不自己抓接口：
 *   神图君的 /photoList 等接口认的是「小红书宿主」带上去的身份，
 *   外面用任何语言发的请求（哪怕签名算得完全正确）都返回「信息有误」。
 *   所以抓取必须由手机端的 XhsSpy 插件完成，抓完推给这台服务器。
 *   服务器负责：存储、画廊展示、代理转发、原文件下载。
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// ---------------------------------------------------------------- 配置

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const TOKEN = process.env.TOKEN || '';           // 导入口令，留空则只允许本机
const UA = 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_FILE = path.join(DATA_DIR, 'db.json');

/* ---------------- 神图君接口常量 ---------------- */

const ST_API = 'https://stapi.youpengw.com/minixhs/v1/shentujun/';
const ST_APPID = '6800e1cb993c2f0001f2dfba';
const ST_TABLE = 'PXhw7UT1B0a9kQDKZsjIASmOezxYG4CHo5Jyfg2b8FLpEvRr3WtVnlqMidu6cN';

/**
 * 服务端能不能自己抓？能。
 * 之前以为不行，是因为 UA 用错了 —— 服务端认的是 UA 里的 xhsminiapp 标识。
 * 实测：UA 带 xhsminiapp 就通，去掉就「信息有误」。
 * Referer 反而不重要。
 */
const ST_UA = 'Dalvik/2.1.0 (Linux; U; Android 10; Readboy_C30 Build/QKQ1.190918.001) '
  + 'Resolution/2560*1600 Version/9.53.3 Build/9533801 Device/(READBOY;Readboy_C30) '
  + 'discover/9.53.3 xhsminiapp/3.152.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.txt': 'text/plain; charset=utf-8'
};

// ---------------------------------------------------------------- 数据库

let db = { version: 1, updated: 0, authors: {}, items: [], meta: {} };
let saveTimer = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadDb() {
  ensureDataDir();
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        db = {
          version: 1,
          updated: parsed.updated || 0,
          authors: parsed.authors || {},
          items: Array.isArray(parsed.items) ? parsed.items : [],
          meta: parsed.meta || {}
        };
      }
    }
  } catch (e) {
    log('读取 db.json 失败，从空库开始：' + e.message);
  }
}

/** 写入是 debounce 的，避免一次导入几百条时反复落盘 */
function saveDb(now) {
  if (now) {
    clearTimeout(saveTimer);
    saveTimer = null;
    writeDbFile();
    return;
  }
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeDbFile();
  }, 400);
}

function writeDbFile() {
  try {
    ensureDataDir();
    db.updated = Date.now();
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db), 'utf8');
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    log('写入 db.json 失败：' + e.message);
  }
}

function log(msg) {
  const t = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${t}] ${msg}`);
}

/* ---------------- 神图君协议 ---------------- */

/**
 * 签名。第一个版本写成 charCode +3 是错的，
 * 正确的是「字符在 62 字表里的下标 +3」，不在表里的（JWT 的 - _ .）原样保留。
 * 服务端能逆推回 token，所以它是可逆混淆，不是哈希。
 */
function stSign(token, ts) {
  const e = token + '###' + ts;
  let out = '';
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    const idx = ST_TABLE.indexOf(c);
    const m = idx < 0 ? c : ST_TABLE[(idx + 3) % 62];
    out += ST_TABLE[Math.floor(Math.random() * 62)] + m
      + ST_TABLE[Math.floor(Math.random() * 62)];
  }
  return out;
}

/** 当前凭证：环境变量优先，其次 db 里存着的 */
function stCreds() {
  return {
    token: process.env.XHS_TOKEN || (db.meta && db.meta.token) || '',
    openid: process.env.XHS_OPENID || (db.meta && db.meta.openid) || ''
  };
}

function decodeJwtExp(token) {
  try {
    const p = token.split('.')[1];
    const json = Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return JSON.parse(json).expire_time || 0;
  } catch (e) {
    return 0;
  }
}

async function stCall(method, data) {
  const { token, openid } = stCreds();
  if (!token || !openid) throw new Error('还没配 token / openid');

  const payload = Object.assign({
    version: 1, appid: ST_APPID, openid, timestamp: Date.now()
  }, data);

  const res = await fetch(ST_API + method, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': ST_UA,
      'sign': stSign(token, Math.round(Date.now() / 1000))
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000)
  });

  const text = await res.text();
  const i = text.lastIndexOf('{"code"');
  const body = i >= 0 ? text.slice(i) : text;
  let json;
  try {
    json = JSON.parse(body);
  } catch (e) {
    throw new Error('返回不是 JSON：' + body.slice(0, 120));
  }
  if (json.code !== 1) {
    throw new Error(`code=${json.code} msg=${json.msg}`);
  }
  return json.data;
}

/** 抓一个作者的全部作品，翻页直到空 */
async function pullAuthor(homepageId, uid, maxPages) {
  const limit = 36;
  const pages = Math.min(Math.max(1, maxPages || 40), 200);
  const seen = new Set(db.items.map((x) => x.id));
  let added = 0, skipped = 0, fetched = 0, emptyStreak = 0;

  for (let page = 1; page <= pages; page++) {
    const data = await stCall('photoList', {
      homepage_id: homepageId,
      classify_id: 0,
      sort_type: 0,
      album_id: 0,
      uid: uid || 0,
      page,
      limit,
      action: 'cover'
    });

    const list = (data && data.photoList) || [];
    if (!list.length) break;
    fetched += list.length;

    const items = [];
    for (const p of list) {
      const url = p.video_url || p.url;
      if (!url) continue;
      const id = String(p.id);
      if (seen.has(id)) { skipped++; continue; }
      seen.add(id);
      items.push({
        id,
        url,
        type: p.file_type === 'video' ? 'video' : 'image',
        thumb: p.thumb_url || '',
        date: p.date || '',
        title: p.title || ''
      });
    }

    if (items.length) {
      added += items.length;
      ingest(homepageId, uid, items, null);
      saveDb(true);
      log(`第 ${page} 页 +${items.length}，累计 ${added}`);
      emptyStreak = 0;
    } else {
      // 整页都是已存在的，说明翻到底了（服务端不认 limit，固定每页 30 条）
      emptyStreak++;
      if (emptyStreak >= 2) break;
    }

    // 注意：不要用 list.length < limit 来判断结束。
    // 实测服务端无论 limit 传多少，都固定返回 30 条。
    await new Promise((r) => setTimeout(r, 350));   // 别把人家打急了
  }

  return { added, skipped, fetched };
}

/** 把一批作品并进库 */
function ingest(homepageId, uid, items, authorMeta) {
  const aid = String(homepageId);
  const old = db.authors[aid] || {};
  db.authors[aid] = {
    uid: uid || old.uid || 0,
    name: (authorMeta && authorMeta.name) || old.name || ('作者 ' + aid),
    avatar: (authorMeta && authorMeta.avatar) || old.avatar || '',
    total: (authorMeta && authorMeta.total) || old.total || 0,
    updated: Date.now()
  };
  for (const it of items) {
    db.items.push(Object.assign({ aid, uid: uid || 0, added: Date.now() }, it));
  }
}

// ---------------------------------------------------------------- 工具

function send(res, code, body, headers) {
  const h = Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {});
  res.writeHead(code, h);
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function sendJson(res, code, obj) {
  send(res, code, JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const max = limit || 8 * 1024 * 1024;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || '';
}

function isLocal(req) {
  const ip = clientIp(req).replace('::ffff:', '');
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

/** 简单口令校验：头部 X-Token、查询串 k、或 body 里的 token 都认 */
function checkAuth(req, q, bodyToken) {
  if (!TOKEN) return isLocal(req);
  const given = req.headers['x-token'] || q.get('k') || bodyToken || '';
  return given === TOKEN;
}

// ---------------------------------------------------------------- 静态文件

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = decodeURIComponent(rel.split('?')[0]);
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404');
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------------------------------------------------------------- 代理转发

/**
 * 把 cdn.youpengw.com / img.yugew.com 的文件流式转出去。
 * 这两个域名实测都无防盗链，但加 UA 无害，且能避免某些 CDN 按 UA 拦。
 */
function proxyStream(req, res, target, asAttachment, filename) {
  let u;
  try {
    u = new URL(target);
  } catch (e) {
    return send(res, 400, 'bad url');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return send(res, 400, 'bad protocol');

  const lib = u.protocol === 'https:' ? https : http;
  const opts = {
    method: 'GET',
    headers: {
      'User-Agent': UA,
      'Accept': '*/*',
      'Referer': u.origin + '/'
    },
    timeout: 20000
  };

  const up = lib.request(u, opts, (r) => {
    // 跟随一次重定向
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
      r.resume();
      const next = new URL(r.headers.location, u).toString();
      return proxyStream(req, res, next, asAttachment, filename);
    }
    if (r.statusCode !== 200) {
      r.resume();
      return send(res, 502, { error: 'upstream ' + r.statusCode });
    }
    const headers = {
      'Content-Type': r.headers['content-type'] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=86400',
      'Accept-Ranges': 'bytes'
    };
    if (r.headers['content-length']) headers['Content-Length'] = r.headers['content-length'];
    if (asAttachment) {
      const fn = encodeURIComponent(filename || path.basename(u.pathname));
      headers['Content-Disposition'] = `attachment; filename*=UTF-8''${fn}`;
    }
    res.writeHead(200, headers);
    r.pipe(res);
  });

  up.on('timeout', () => { up.destroy(new Error('upstream timeout')); });
  up.on('error', (e) => {
    if (!res.headersSent) send(res, 502, { error: String(e.message || e) });
    else res.destroy();
  });
  up.end();
}

// ---------------------------------------------------------------- 业务

function listItems(q) {
  const aid = q.get('author') || '';
  const type = q.get('type') || '';          // image / video
  const kw = (q.get('q') || '').trim().toLowerCase();
  const page = Math.max(1, parseInt(q.get('page') || '1', 10));
  const limit = Math.min(200, Math.max(1, parseInt(q.get('limit') || '60', 10)));

  let arr = db.items;
  if (aid) arr = arr.filter((x) => String(x.aid) === String(aid));
  if (type) arr = arr.filter((x) => x.type === type);
  if (kw) {
    arr = arr.filter((x) => {
      const a = db.authors[x.aid] || {};
      return (x.title || '').toLowerCase().includes(kw) || (a.name || '').toLowerCase().includes(kw);
    });
  }
  const total = arr.length;
  const start = (page - 1) * limit;
  const slice = arr.slice(start, start + limit).map((x) => Object.assign({}, x, {
    author: db.authors[x.aid] ? db.authors[x.aid].name : '',
    // 视频没有封面时不要回退成原视频，否则列表一屏会把几百 MB 视频全拉下来
    thumbUrl: x.type === 'video'
      ? (x.thumb ? '/p/' + x.id + '?t=thumb' : '')
      : '/p/' + x.id
  }));
  return { total, page, limit, items: slice };
}

function handleImport(req, res, q) {
  readBody(req).then((raw) => {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: 'JSON 解析失败' });
    }
    if (!checkAuth(req, q, payload.token)) {
      return sendJson(res, 401, { ok: false, error: '口令不对' });
    }

    const author = payload.author || {};
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (!items.length) return sendJson(res, 400, { ok: false, error: 'items 是空的' });

    let aid = String(author.homepage_id || items[0].aid || items[0].homepage_id || '');
    if (!aid) return sendJson(res, 400, { ok: false, error: '缺少 homepage_id' });

    // 作者信息
    const old = db.authors[aid] || {};
    db.authors[aid] = {
      uid: author.uid || old.uid || 0,
      name: author.name || old.name || ('作者 ' + aid),
      avatar: author.avatar || old.avatar || '',
      total: author.total || old.total || 0,
      updated: Date.now()
    };

    // 去重靠 id
    const seen = new Set(db.items.map((x) => x.id));
    let added = 0, skipped = 0;
    for (const it of items) {
      const url = it.url || it.video_url || '';
      if (!url) { skipped++; continue; }
      const id = String(it.id || hashId(url));
      if (seen.has(id)) { skipped++; continue; }
      seen.add(id);
      db.items.push({
        id,
        aid,
        uid: it.uid || db.authors[aid].uid || 0,
        type: it.type || (it.file_type === 'video' ? 'video' : 'image'),
        url,
        thumb: it.thumb || it.thumb_url || '',
        date: it.date || '',
        title: it.title || '',
        added: Date.now()
      });
      added++;
    }
    saveDb(true);
    log(`导入 ${aid} 新增 ${added}，跳过 ${skipped}，总 ${db.items.length}`);
    sendJson(res, 200, {
      ok: true, author: db.authors[aid], added, skipped, total: db.items.length
    });
  }).catch((e) => sendJson(res, 400, { ok: false, error: String(e.message || e) }));
}

function hashId(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return 'h' + (h >>> 0).toString(36);
}

// ---------------------------------------------------------------- 路由

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = u.pathname;
  const q = u.searchParams;

  // CORS，方便插件和外部页面直接调
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (pathname === '/health') {
      return sendJson(res, 200, {
        ok: true, items: db.items.length, authors: Object.keys(db.authors).length,
        uptime: Math.round(process.uptime()), node: process.version
      });
    }

    if (pathname === '/api/list') {
      return sendJson(res, 200, listItems(q));
    }

    if (pathname === '/api/authors') {
      const arr = Object.keys(db.authors).map((aid) => Object.assign({ aid }, db.authors[aid], {
        count: db.items.filter((x) => x.aid === aid).length
      }));
      arr.sort((a, b) => b.count - a.count);
      return sendJson(res, 200, { authors: arr });
    }

    if (pathname === '/api/import' && req.method === 'POST') {
      return handleImport(req, res, q);
    }

    // 服务端自己抓。需要先配好 token + openid
    if (pathname === '/api/pull') {
      const aid = q.get('homepage_id') || q.get('aid') || '';
      const uid = parseInt(q.get('uid') || '0', 10);
      const pages = parseInt(q.get('pages') || '40', 10);
      if (!aid) return sendJson(res, 400, { ok: false, error: '缺少 homepage_id' });
      if (!checkAuth(req, q)) return sendJson(res, 401, { ok: false, error: '口令不对' });
      return pullAuthor(aid, uid, pages)
        .then((r) => sendJson(res, 200, Object.assign(
          { ok: true, homepage_id: aid, total: db.items.length }, r)))
        .catch((e) => sendJson(res, 502, { ok: false, error: String(e.message || e) }));
    }

    if (pathname === '/api/config') {
      if (req.method !== 'POST') {
        const c = stCreds();
        return sendJson(res, 200, {
          ok: true,
          has_token: !!c.token,
          has_openid: !!c.openid,
          token_expire: c.token ? decodeJwtExp(c.token) : 0,
          now: Math.round(Date.now() / 1000)
        });
      }
      return readBody(req).then((raw) => {
        let p = {};
        try { p = JSON.parse(raw); } catch (e) { }
        if (!checkAuth(req, q, p.token)) return sendJson(res, 401, { ok: false, error: '口令不对' });
        db.meta = db.meta || {};
        if (p.xhs_token) db.meta.token = String(p.xhs_token).trim();
        if (p.openid) db.meta.openid = String(p.openid).trim();
        if (p.name) db.meta.name = String(p.name);
        saveDb(true);
        const c = stCreds();
        sendJson(res, 200, {
          ok: true, has_token: !!c.token, has_openid: !!c.openid,
          token_expire: c.token ? decodeJwtExp(c.token) : 0
        });
      }).catch((e) => sendJson(res, 400, { ok: false, error: String(e.message || e) }));
    }

    if (pathname === '/api/stats') {
      const images = db.items.filter((x) => x.type === 'image').length;
      return sendJson(res, 200, {
        items: db.items.length, images, videos: db.items.length - images,
        authors: Object.keys(db.authors).length, updated: db.updated
      });
    }

    // /p/<id>          代理原图（视频默认返回原文件，?t=thumb 返回封面）
    // /d/<id>          强制下载
    if (pathname.startsWith('/p/') || pathname.startsWith('/d/')) {
      const download = pathname.startsWith('/d/');
      const id = decodeURIComponent(pathname.slice(3));
      const item = db.items.find((x) => x.id === id);
      if (!item) return send(res, 404, 'not found');
      let target = item.url;
      if (q.get('t') === 'thumb' && item.thumb) target = item.thumb;
      const name = (item.title || item.id) + extOf(target);
      return proxyStream(req, res, target, download, name);
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, error: '未知接口' });
    }

    return serveStatic(req, res, pathname);
  } catch (e) {
    log('请求处理异常 ' + (e && e.stack ? e.stack : e));
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(e.message || e) });
    else res.destroy();
  }
});

function extOf(u) {
  try {
    const p = new URL(u).pathname;
    const m = p.match(/(\.[a-zA-Z0-9]{2,5})$/);
    return m ? m[1].toLowerCase() : '';
  } catch (e) {
    return '';
  }
}

// ---------------------------------------------------------------- 启动

loadDb();
server.listen(PORT, HOST, () => {
  log(`神图君画廊已启动  http://${HOST}:${PORT}`);
  log(`数据目录 ${DATA_DIR}`);
  log(`作品 ${db.items.length} 条 / 作者 ${Object.keys(db.authors).length} 位`);
  if (!TOKEN) log('未设置 TOKEN，导入接口只允许本机访问');
});

process.on('SIGTERM', () => { saveDb(true); log('收到 SIGTERM，已保存退出'); process.exit(0); });
process.on('SIGINT', () => { saveDb(true); log('收到 SIGINT，已保存退出'); process.exit(0); });
