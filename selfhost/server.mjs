// Private PetitMaker host: one owner (username + Argon2id hash from the environment), cloud maps
// with full revision history, live push to open editors, and the design tools behind an API key.
import http from 'node:http';
import { argon2, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync, statSync, createReadStream } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { catalog, schemas, templates } from '../dist-engine/engine.js';

process.umask(0o077);
const env = name => {const v = process.env[name]; delete process.env[name]; return v;};

// ---- configuration --------------------------------------------------------------------------
const origin = new URL(env('PUBLIC_ORIGIN') || 'http://127.0.0.1:8080').origin;
const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
if (!local && !origin.startsWith('https://')) throw Error('PUBLIC_ORIGIN requires HTTPS');
const username = env('PETIT_USERNAME');
const passwordHash = (env('PETIT_PASSWORD_HASH') || '').trim();
const apiKey = env('PETIT_API_KEY');
if (!username) throw Error('Set PETIT_USERNAME');
if (!apiKey || apiKey.length < 24 || /[^\x21-\x7e]/.test(apiKey)) throw Error('Set PETIT_API_KEY to a random printable key of at least 24 characters');

/** `$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>` (PHC string, unpadded base64). */
function parsePhc(phc) {
  const m = /^\$argon2id\$v=19\$([a-z0-9=,]+)\$([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]+={0,2})$/.exec(phc);
  if (!m) throw Error('PETIT_PASSWORD_HASH must be an argon2id PHC string ($argon2id$v=19$m=…,t=…,p=…$salt$hash); generate one with selfhost/hash-password.mjs');
  const p = Object.fromEntries(m[1].split(',').map(kv => kv.split('=')).map(([k, v]) => [k, Number(v)]));
  const salt = Buffer.from(m[2], 'base64'), tag = Buffer.from(m[3], 'base64');
  if (!(p.m >= 8 * p.p && p.m <= 262144 && p.t >= 1 && p.t <= 16 && p.p >= 1 && p.p <= 16) || salt.length < 8 || tag.length < 16 || tag.length > 64)
    throw Error('PETIT_PASSWORD_HASH parameters are out of range (m ≤ 262144 KiB, t ≤ 16, p ≤ 16)');
  return {params: {memory: p.m, passes: p.t, parallelism: p.p, nonce: salt, tagLength: tag.length}, tag};
}
const credential = parsePhc(passwordHash);
const argon = promisify(argon2);
// One verification at a time keeps a burst of logins from multiplying the memory cost.
let verifying = Promise.resolve();
function verifyPassword(password) {
  const run = verifying.then(() => argon('argon2id', {...credential.params, message: Buffer.from(password, 'utf8')}));
  verifying = run.catch(() => {});
  return run.then(out => timingSafeEqual(out, credential.tag));
}
const sha = value => createHash('sha256').update(value).digest();
const hex = value => sha(value).toString('hex');
const sameSecret = (a, b) => timingSafeEqual(sha(a), sha(b));
// Sessions belong to the credential that issued them: rotating the username or hash signs everyone out.
const credentialId = hex(username + '\n' + passwordHash).slice(0, 16);
const cookieName = local ? 'petit_session' : '__Host-petit_session';
const cookieAttrs = '; Path=/; HttpOnly; SameSite=Strict' + (local ? '' : '; Secure');
const sessionDays = 30;

// ---- storage ----------------------------------------------------------------------------------
const dataDir = resolve(process.env.DATA_DIR || '/data');
mkdirSync(dataDir, {recursive: true});
const db = new DatabaseSync(resolve(dataDir, 'maps.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
  DROP TABLE IF EXISTS owner;
  CREATE TABLE IF NOT EXISTS revisions (map TEXT, rev INTEGER, actor TEXT, stamp TEXT, label TEXT, payload BLOB,
    request TEXT, fingerprint TEXT, PRIMARY KEY(map,rev), UNIQUE(map,request));
  CREATE TABLE IF NOT EXISTS maps (id TEXT PRIMARY KEY, title TEXT NOT NULL, created TEXT NOT NULL, deleted TEXT);
  CREATE TABLE IF NOT EXISTS thumbs (map TEXT PRIMARY KEY, rev INTEGER, png BLOB);`);
if (!db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'credential')) {
  db.exec('DROP TABLE IF EXISTS sessions; CREATE TABLE sessions (digest TEXT PRIMARY KEY, expires INTEGER, credential TEXT)');
}
// Revisions from the retired per-map tokens were API writes.
db.exec(`UPDATE revisions SET actor='api' WHERE actor LIKE 'token:%'`);
// Maps written before the gallery existed get a row named after their id.
db.exec(`INSERT INTO maps(id,title,created) SELECT map, map, min(stamp) FROM revisions WHERE map NOT IN (SELECT id FROM maps) GROUP BY map`);
const get = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {const out = fn(); db.exec('COMMIT'); return out;} catch (e) {db.exec('ROLLBACK'); throw e;}
}
const head = map => get('SELECT max(rev) AS n FROM revisions WHERE map=?', map).n || 0;
function fileAt(map, rev) {
  const row = get('SELECT payload FROM revisions WHERE map=? AND rev=?', map, rev);
  if (!row) fail(404, '地图版本不存在');
  return JSON.parse(gunzipSync(row.payload));
}
const mapRow = id => get('SELECT * FROM maps WHERE id=?', id);
const summarySql = `SELECT m.id, m.title, m.created, m.deleted, r.rev AS revision, r.stamp AS updated, r.actor, r.label
  FROM maps m LEFT JOIN revisions r ON r.map=m.id AND r.rev=(SELECT max(rev) FROM revisions WHERE map=m.id)`;
const summary = id => get(summarySql + ' WHERE m.id=?', id);

// ---- map engine workers ------------------------------------------------------------------------
const queue = [];
let running = 0;
async function execute(workerData) {
  if (running >= 2) {
    if (queue.length >= 32) fail(503, '地图引擎忙，请稍后重试');
    await new Promise(ok => queue.push(ok));
  }
  running++;
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), {workerData, resourceLimits: {maxOldGenerationSizeMb: 512}});
  let timer;
  try {
    return await new Promise((ok, reject) => {
      timer = setTimeout(() => reject(Object.assign(Error('地图操作超时'), {status: 504})), 60000);
      worker.once('message', m => m.error ? reject(Object.assign(Error(m.error), {status: 400})) : ok(m.value));
      worker.once('error', reject);
      worker.once('exit', () => reject(Error('地图操作中断')));
    });
  } finally {clearTimeout(timer); await worker.terminate(); running--; queue.shift()?.();}
}
const thumbJobs = new Map();
async function thumbnail(map, rev) {
  const cached = get('SELECT rev, png FROM thumbs WHERE map=?', map);
  if (cached?.rev === rev) return cached.png;
  const key = map + '@' + rev;
  if (!thumbJobs.has(key)) {
    thumbJobs.set(key, execute({op: 'thumb', file: fileAt(map, rev)}).then(url => {
      const png = Buffer.from(url.split(',')[1], 'base64');
      if (rev === head(map)) run('INSERT OR REPLACE INTO thumbs VALUES(?,?,?)', map, rev, png);
      return png;
    }).finally(() => thumbJobs.delete(key)));
  }
  return thumbJobs.get(key);
}

// ---- live events -------------------------------------------------------------------------------
const listeners = new Map(); // map id, or '*' for the gallery → Set of {res, browser}
const presence = new Map();  // map id → what the open editor has selected
function publish(map, event) {
  const line = 'data: ' + JSON.stringify({map, ...event}) + '\n\n';
  for (const key of [map, '*']) for (const l of listeners.get(key) || []) l.res.write(line);
}
const viewerCount = map => [...listeners.get(map) || []].filter(l => l.browser).length;

// ---- static files and pages --------------------------------------------------------------------
const staticRoot = resolve('dist');
const assetDir = resolve(staticRoot, 'assets');
const assetNames = readdirSync(assetDir);
const asset = stem => {
  const name = assetNames.find(n => n.startsWith(stem + '-') && /^[^.]+-[\w-]{8}\.\w+$/.test(n));
  if (!name) throw Error('missing built asset ' + stem);
  return '/assets/' + name;
};
const publicAssets = new Set(['Quicksand-Medium', 'Quicksand-Bold', 'AlibabaPuHuiTi-Medium', 'AlibabaPuHuiTi-Bold', 'AlibabaPuHuiTi-Heavy',
  ...templates().map(t => 'planet-' + t.id)].map(asset));
function page(file) {
  return readFileSync(new URL(file, import.meta.url), 'utf8').replace(/%ASSET:([\w-]+)%/g, (_, stem) => asset(stem));
}
const pages = {login: page('login.html'), maps: page('maps.html')};
const mime = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.jpg': 'image/jpeg', '.gif': 'image/gif', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.ico': 'image/x-icon', '.txt': 'text/plain'};
const securityHeaders = Object.fromEntries(readFileSync(resolve(staticRoot, '_headers'), 'utf8').split('/*\n')[1].split('\n\n')[0].trim().split('\n').map(line => {
  const i = line.indexOf(':'); return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
}));
if (local) delete securityHeaders['Strict-Transport-Security'];
const selfFiles = {'/app/maps.js': 'maps.js', '/login/island.png': 'island.png'};

// ---- request helpers ---------------------------------------------------------------------------
function fail(status, message) {throw Object.assign(Error(message), {status});}
const maxBody = 32 * 1024 * 1024;
async function readBody(req, limit = maxBody) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) fail(413, '请求太大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
const idPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const newId = () => randomBytes(6).toString('base64url').replace(/[-_]/g, 'x').toLowerCase();
function title(value, fallback) {
  const t = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!t && fallback !== undefined) return fallback;
  if (!t || t.length > 60) fail(400, '地图名称需要 1–60 个字符');
  return t;
}
function label(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : fallback;
}
let failures = [];

http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(securityHeaders)) res.setHeader(k, v);
  res.setHeader('Cache-Control', 'private, no-store');
  const json = (obj, status = 200) => {res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(obj));};
  const html = text => {res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}); res.end(text);};
  const redirect = (path, cookie) => {res.writeHead(303, {Location: path, ...(cookie ? {'Set-Cookie': cookie} : {})}); res.end();};
  const sendFile = (file, cache) => {
    res.writeHead(200, {'Content-Type': mime[extname(file)] || 'application/octet-stream', ...(cache ? {'Cache-Control': cache} : {})});
    createReadStream(file).on('error', () => res.destroy()).pipe(res);
  };
  try {
    const url = new URL(req.url, origin);
    const path = url.pathname;
    const post = req.method === 'POST';
    if (!post && req.method !== 'GET' && req.method !== 'HEAD') fail(405, '不支持的方法');
    const bearer = req.headers.authorization?.match(/^Bearer ([\x21-\x7e]+)$/)?.[1];
    // Browsers always send Origin on POST; a tool with the API key may omit it.
    if (post && req.headers.origin !== origin && (req.headers.origin || !bearer)) fail(403, '请求来源不匹配');

    // Public: the login page and the fonts and pictures it draws with.
    if (!post && publicAssets.has(path)) return sendFile(resolve(staticRoot, '.' + path), 'public, max-age=31536000, immutable');
    if (!post && path === '/login/island.png') return sendFile(new URL('island.png', import.meta.url).pathname, 'public, max-age=86400');
    if (!post && path === '/login/logo.png') return sendFile(resolve(staticRoot, 'logo-256.png'), 'public, max-age=86400');
    if (path === '/login') {
      const next = url.searchParams.get('next');
      const back = next && /^\/m\/[a-zA-Z0-9_-]{1,64}$/.test(next) ? next : '/';
      if (!post) {
        const notice = {1: '用户名或密码不正确', 2: '尝试次数过多，请五分钟后再试'}[url.searchParams.get('failed')] || '';
        return html(pages.login.replace('%ERROR%', notice).replace('%NEXT%', back === '/' ? '' : '?next=' + encodeURIComponent(back)));
      }
      const retry = code => redirect('/login?failed=' + code + (back === '/' ? '' : '&next=' + encodeURIComponent(back)));
      failures = failures.filter(t => t > Date.now() - 300_000);
      if (failures.length >= 10) return retry(2);
      const form = new URLSearchParams(await readBody(req, 4096));
      const passwordOk = await verifyPassword(form.get('password') || '');
      if (!passwordOk || !sameSecret(form.get('username') || '', username)) {failures.push(Date.now()); return retry(1);}
      failures = [];
      const value = randomBytes(32).toString('base64url');
      run('DELETE FROM sessions WHERE expires<=? OR credential<>?', Date.now(), credentialId);
      run('INSERT INTO sessions VALUES(?,?,?)', hex(value), Date.now() + 86400_000 * sessionDays, credentialId);
      return redirect(back, cookieName + '=' + value + cookieAttrs + '; Max-Age=' + 86400 * sessionDays);
    }

    // Everything else needs the owner's session or the API key, never both.
    const cookie = (req.headers.cookie || '').split(/;\s*/).find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const sessionDigest = cookie && hex(cookie);
    const sessionValid = () => !!get('SELECT 1 FROM sessions WHERE digest=? AND expires>? AND credential=?', sessionDigest, Date.now(), credentialId);
    const session = !bearer && !!cookie && sessionValid();
    const apiClient = !!bearer && sameSecret(bearer, apiKey);
    if (!session && !apiClient) {
      if (!post && !path.startsWith('/api/')) return redirect('/login' + (/^\/m\/[\w-]+$/.test(path) ? '?next=' + encodeURIComponent(path) : ''));
      fail(401, '请登录或检查 API Key');
    }
    if (session) run('UPDATE sessions SET expires=? WHERE digest=?', Date.now() + 86400_000 * sessionDays, sessionDigest);
    if (path === '/logout' && post && session) {
      run('DELETE FROM sessions WHERE digest=?', sessionDigest);
      return redirect('/login', cookieName + '=' + cookieAttrs + '; Max-Age=0');
    }

    if (!path.startsWith('/api/')) {
      if (!session || post) fail(403, '需要网页登录');
      if (path === '/') return html(pages.maps);
      if (selfFiles[path]) return sendFile(new URL(selfFiles[path], import.meta.url).pathname);
      const editor = /^\/m\/([a-zA-Z0-9_-]{1,64})$/.exec(path);
      if (editor) {
        const row = mapRow(editor[1]);
        if (!row || row.deleted) return redirect('/');
        return sendFile(resolve(staticRoot, 'index.html'));
      }
      if (path === '/index.html') return redirect('/');
      let file = resolve(staticRoot, '.' + decodeURIComponent(path));
      if (!file.startsWith(staticRoot + sep)) fail(404, '不存在');
      if (statSync(file, {throwIfNoEntry: false})?.isDirectory()) file = resolve(file, 'index.html');
      if (!statSync(file, {throwIfNoEntry: false})?.isFile()) fail(404, '不存在');
      return sendFile(file, path.startsWith('/assets/') ? 'private, max-age=31536000, immutable' : undefined);
    }

    const actor = session ? 'browser' : 'api';
    let input = {};
    if (post) {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, '需要 JSON');
      try {input = JSON.parse(await readBody(req));} catch (e) {if (e.status) throw e; fail(400, '无效 JSON');}
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '需要 JSON 对象');
    }

    // ---- collection endpoints ----
    if (path === '/api/session') return json({user: session ? username : null, actor});
    if (path === '/api/templates') return json(templates().map(t => ({...t, image: asset('planet-' + t.id)})));
    if (path === '/api/tools') return json(schemas);
    if (path === '/api/catalog') return json(catalog(url.searchParams.get('q') || ''));
    if (path === '/api/events') return stream('*', !bearer);
    if (path === '/api/maps') {
      if (!post) {
        const trash = url.searchParams.get('deleted') === '1';
        return json(all(summarySql + ` WHERE m.deleted IS ${trash ? 'NOT ' : ''}NULL ORDER BY coalesce(r.stamp,m.created) DESC`)
          .map(m => ({...m, viewers: viewerCount(m.id)})));
      }
      const id = input.id === undefined ? newId() : String(input.id);
      if (!idPattern.test(id)) fail(400, '地图 ID 只能用英文、数字、横线或下划线');
      let file, name, what;
      if (input.from !== undefined) {
        const source = mapRow(String(input.from));
        if (!source) fail(404, '源地图不存在');
        const rev = input.rev === undefined ? head(source.id) : Number(input.rev);
        file = fileAt(source.id, rev);
        name = title(input.title, source.title + ' 副本');
        what = '复制自「' + source.title + '」v' + rev;
      } else if (input.image !== undefined || input.link !== undefined) {
        if (input.image !== undefined && typeof input.image !== 'string') fail(400, '分享图需要 base64 编码的 PNG');
        if (input.link !== undefined && (typeof input.link !== 'string' || input.link.length > 20000)) fail(400, '无效分享链接');
        const shared = await execute({op: 'share', png: input.image, link: input.link});
        file = shared.file;
        name = title(input.title, shared.title || '分享的地图');
        what = input.image !== undefined ? '从分享图导入' : '从分享链接导入';
      } else if (input.file !== undefined) {
        file = await execute({op: 'normalize', file: input.file});
        name = title(input.title);
        what = '导入地图';
      } else {
        const template = String(input.template || 'hexia');
        const start = input.start === 'flat' ? 'flat' : 'original';
        file = await execute({op: 'blank', template, start});
        name = title(input.title);
        what = start === 'flat' ? '新建（平地）' : '新建（原始地形）';
      }
      transaction(() => {
        if (mapRow(id)) fail(409, '地图 ID 已存在');
        run('INSERT INTO maps(id,title,created) VALUES(?,?,?)', id, name, new Date().toISOString());
        insertRevision(id, 1, file, what, null, null, actor);
      });
      publish(id, {type: 'created', title: name});
      return json({...summary(id), viewers: 0}, 201);
    }

    // ---- one map ----
    const match = /^\/api\/maps\/([a-zA-Z0-9_-]{1,64})\/(meta|events|file|thumb|history|presence|run|save|restore|delete|undelete|tools|catalog)$/.exec(path);
    if (!match) fail(404, '接口不存在');
    const [, map, op] = match;
    if (op === 'tools') return json(schemas);
    if (op === 'catalog') return json(catalog(url.searchParams.get('q') || ''));
    const row = mapRow(map);
    if (!row) fail(404, '地图不存在');
    const revision = head(map);
    if (!post) {
      if (op === 'events') return stream(map, !bearer);
      if (op === 'meta') return json({...summary(map), viewers: viewerCount(map)});
      if (op === 'presence') return json(presence.get(map) || {selection: [], region: [], at: null});
      if (op === 'history') {
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
        return json(all('SELECT rev,actor,stamp,label FROM revisions WHERE map=? ORDER BY rev DESC LIMIT 100 OFFSET ?', map, offset));
      }
      if (op === 'file') {
        const rev = url.searchParams.has('rev') ? Number(url.searchParams.get('rev')) : revision;
        return json({revision: rev, file: fileAt(map, rev)});
      }
      if (op === 'thumb') {
        const rev = url.searchParams.has('rev') ? Math.min(Number(url.searchParams.get('rev')) || revision, revision) : revision;
        const png = await thumbnail(map, rev);
        res.writeHead(200, {'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=31536000, immutable'});
        return res.end(png);
      }
      fail(405, '需要 POST');
    }

    if (op === 'presence') {
      if (!session) fail(403, '只有网页会上报选区');
      presence.set(map, {...cleanPresence(input), at: new Date().toISOString()});
      publish(map, {type: 'presence'});
      return json({ok: true});
    }
    if (op === 'meta') {
      run('UPDATE maps SET title=? WHERE id=?', title(input.title), map);
      publish(map, {type: 'meta', title: mapRow(map).title});
      return json(summary(map));
    }
    if (op === 'delete' || op === 'undelete') {
      run('UPDATE maps SET deleted=? WHERE id=?', op === 'delete' ? new Date().toISOString() : null, map);
      publish(map, {type: op === 'delete' ? 'deleted' : 'created', title: row.title});
      return json(summary(map));
    }
    if (row.deleted) fail(410, '地图已在回收站，请先恢复');

    // ---- revisions: save, restore, run ----
    const fingerprint = hex(JSON.stringify([actor, op, input]));
    function replay() {
      if (input.request === undefined) return false;
      if (typeof input.request !== 'string' || input.request.length > 100) fail(400, '无效请求 ID');
      const done = get('SELECT rev,fingerprint FROM revisions WHERE map=? AND request=?', map, input.request);
      if (!done) return false;
      if (done.fingerprint !== fingerprint) fail(409, '请求 ID 已使用');
      json({revision: done.rev, replayed: true, committed: true});
      return true;
    }
    if (replay()) return;
    const check = () => {if (input.base !== head(map)) fail(409, '云端版本已变化（现为 v' + head(map) + '），请读取最新版本');};
    let file, results, what;
    if (op === 'run') {
      if (!Array.isArray(input.calls) || !input.calls.length || input.calls.length > 100) fail(400, '每批需要 1–100 个操作');
      const edits = input.calls.some(c => schemas.find(s => s.name === c?.name)?.access !== 'read');
      if (edits && input.preview !== true) check();
      const outcome = await execute({op: 'design', file: fileAt(map, revision), calls: input.calls, writable: true, presence: presence.get(map)});
      results = outcome.results;
      if (outcome.failed) return json({revision, results, committed: false}, 422);
      file = outcome.file;
      if (!file || input.preview === true) return json({revision, results, committed: false});
      what = label(input.label, input.calls.map(c => c.name).join(', '));
    } else if (op === 'restore') {
      check();
      file = fileAt(map, Number(input.rev));
      what = label(input.label, '恢复到 v' + Number(input.rev));
    } else if (op === 'save') {
      check();
      file = await execute({op: 'normalize', file: input.file});
      what = label(input.label, actor === 'browser' ? '网页编辑' : '整图导入');
    } else fail(405, '需要 GET');
    if (replay()) return;
    const rev = transaction(() => {
      check();
      insertRevision(map, input.base + 1, file, what, input.request, fingerprint, actor);
      return input.base + 1;
    });
    publish(map, {type: 'revision', rev, actor, label: what});
    json({revision: rev, results, committed: true});
  } catch (e) {
    if (res.headersSent) return res.destroy();
    if (!e.status) console.error(e);
    json({error: e.status ? e.message : '服务内部错误'}, e.status || 500);
  }

  function insertRevision(map, rev, file, what, request, fingerprint, who = 'browser') {
    const encoded = Buffer.from(JSON.stringify(file));
    if (encoded.length > maxBody) fail(413, '地图太大');
    run('INSERT INTO revisions VALUES(?,?,?,?,?,?,?,?)', map, rev, who, new Date().toISOString(), what, gzipSync(encoded), request ?? null, fingerprint);
  }

  function stream(key, browser) {
    res.writeHead(200, {'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no'});
    const set = listeners.get(key) || new Set();
    listeners.set(key, set);
    const me = {res, browser};
    set.add(me);
    res.write('retry: 2000\ndata: ' + JSON.stringify(key === '*' ? {type: 'hello'} : {type: 'hello', map: key, rev: head(key)}) + '\n\n');
    const cookie = (req.headers.cookie || '').split(/;\s*/).find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const keepalive = setInterval(() => {
      if (me.browser && !get('SELECT 1 FROM sessions WHERE digest=? AND expires>? AND credential=?', hex(cookie || ''), Date.now(), credentialId)) res.end();
      else res.write(': heartbeat\n\n');
    }, 15000);
    if (key !== '*') publish(key, {type: 'viewers', viewers: viewerCount(key)});
    res.once('close', () => {
      clearInterval(keepalive); set.delete(me);
      if (!set.size) listeners.delete(key);
      if (key !== '*') publish(key, {type: 'viewers', viewers: viewerCount(key)});
    });
  }
}).listen(Number(process.env.PORT || 8080), process.env.BIND || '0.0.0.0');

function cleanPresence(input) {
  const int = v => Number.isInteger(v) && Math.abs(v) <= 8192;
  const selection = (Array.isArray(input.selection) ? input.selection : []).slice(0, 2000).flatMap(r =>
    r?.kind === 'object' && typeof r.id === 'string' && r.id.length <= 64 ? [{kind: 'object', id: r.id}]
      : r?.kind === 'terrain' && int(r.x) && int(r.y) ? [{kind: 'terrain', x: r.x, y: r.y}] : []);
  const region = (Array.isArray(input.region) ? input.region : []).slice(0, 50000).flatMap(c => int(c?.x) && int(c?.y) ? [{x: c.x, y: c.y}] : []);
  const view = input.view && ['x1', 'y1', 'x2', 'y2'].every(k => Number.isFinite(input.view[k])) ? {x1: input.view.x1, y1: input.view.y1, x2: input.view.x2, y2: input.view.y2} : null;
  return {selection, region, view};
}
console.log('PetitMaker self-host listening on', origin);
