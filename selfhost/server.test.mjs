// node --test selfhost/server.test.mjs   (after building dist/ and dist-engine/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { once } from 'node:events';
import net from 'node:net';
import { randomUUID } from 'node:crypto';

const fixture = () => JSON.parse(gunzipSync(readFileSync('src/__tests__/fixtures/compat/2.2.1053/hexia-empty.json-min.json.gz')));
const hashOf = password => execFileSync(process.execPath, ['selfhost/hash-password.mjs'], {input: password, encoding: 'utf8'}).trim();

async function freePort() {
  const sock = net.createServer().listen(0, '127.0.0.1');
  await once(sock, 'listening');
  const port = sock.address().port;
  await new Promise(resolve => sock.close(resolve));
  return port;
}

test('login by argon2id hash, gallery, map lifecycle, tools, merge-safe revisions and API key', async () => {
  const data = mkdtempSync(join(tmpdir(), 'petit-test-'));
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port, password = 'pw-' + randomUUID();
  let child, key = randomUUID() + randomUUID(), hash = hashOf(password);
  async function start() {
    child = spawn(process.execPath, ['selfhost/server.mjs'], {env: {...process.env, BIND: '127.0.0.1', PUBLIC_ORIGIN: origin, PORT: String(port), DATA_DIR: data,
      PETIT_USERNAME: 'owner', PETIT_PASSWORD_HASH: hash, PETIT_API_KEY: key}, stdio: ['ignore', 'ignore', 'inherit']});
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error('server exited');
      try {await fetch(origin + '/login'); return;} catch {await new Promise(r => setTimeout(r, 50));}
    }
    throw Error('startup timeout');
  }
  async function stop() {if (child && child.exitCode === null) {const done = once(child, 'exit'); child.kill(); await done;} child = null;}
  try {
    await start();
    // Pages and login.
    assert.equal((await fetch(origin + '/', {redirect: 'manual'})).headers.get('location'), '/login');
    assert.equal((await fetch(origin + '/m/abc', {redirect: 'manual'})).headers.get('location'), '/login?next=%2Fm%2Fabc');
    const bad = await fetch(origin + '/login', {method: 'POST', headers: {Origin: origin}, body: new URLSearchParams({username: 'owner', password: 'nope'}), redirect: 'manual'});
    assert.equal(bad.headers.get('location'), '/login?failed=1');
    assert.match(await (await fetch(origin + '/login?failed=1')).text(), /用户名或密码不正确/);
    const login = await fetch(origin + '/login', {method: 'POST', headers: {Origin: origin}, body: new URLSearchParams({username: 'owner', password}), redirect: 'manual'});
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const owner = {Cookie: cookie, Origin: origin};
    assert.match(await (await fetch(origin + '/', {headers: owner})).text(), /我的地图/);
    const font = (await (await fetch(origin + '/login')).text()).match(/\/assets\/Quicksand-Bold-[\w-]+\.woff2/)[0];
    assert.equal((await fetch(origin + font)).status, 200, 'login fonts are public');

    const request = (endpoint, body, auth = owner) => fetch(origin + endpoint, {method: body ? 'POST' : 'GET', headers: {...auth, 'Content-Type': 'application/json'}, body: body && JSON.stringify(body)});
    const ok = async (...a) => {const r = await request(...a); const j = await r.json(); assert.ok(r.ok, JSON.stringify(j)); return j;};
    const auth = {Authorization: 'Bearer ' + key};

    // Gallery: create blank, import, duplicate, rename, delete.
    assert.equal((await request('/api/maps', {title: 'x'}, {Cookie: cookie})).status, 403, 'cross-origin POST refused');
    const blank = await ok('/api/maps', {title: '春日小镇', template: 'tafa', start: 'flat'});
    assert.equal(blank.revision, 1);
    const main = await ok('/api/maps', {id: 'main', title: '主图', file: fixture()}, auth);
    assert.equal(main.actor, 'api');
    assert.equal((await request('/api/maps', {id: 'main', title: 'dup', file: fixture()})).status, 409);
    const share = readFileSync('src/__tests__/fixtures/glyph/social-1080-double-jpeg.png').toString('base64');
    const shared = await ok('/api/maps', {image: share});
    assert.equal(shared.title, '鱼松的爱心桃花岛');
    assert.match((await (await request('/api/maps', {image: readFileSync('selfhost/island.png').toString('base64')})).json()).error, /没有找到地图分享码/);
    await ok('/api/maps/' + shared.id + '/delete', {});
    const copy = await ok('/api/maps', {from: 'main'});
    assert.equal(copy.title, '主图 副本');
    await ok('/api/maps/' + copy.id + '/meta', {title: '草稿'});
    await ok('/api/maps/' + copy.id + '/delete', {});
    assert.deepEqual((await ok('/api/maps')).map(m => m.id).sort(), [blank.id, 'main'].sort());
    assert.ok((await ok('/api/maps?deleted=1')).some(m => m.title === '草稿'));
    assert.equal((await request('/api/maps/' + copy.id + '/run', {base: 1, calls: [{name: 'get_annotations', input: {}}]})).status, 410);
    const png = await request('/api/maps/main/thumb');
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await png.arrayBuffer()).toString('ascii', 1, 4), 'PNG');
    assert.equal((await fetch(origin + '/m/' + copy.id, {headers: owner, redirect: 'manual'})).headers.get('location'), '/');
    assert.equal((await fetch(origin + '/m/main', {headers: owner})).status, 200);

    // Tools, presence, previews, failures and optimistic concurrency.
    const path = '/api/maps/main/';
    const tools = await ok(path + 'tools', null, auth);
    assert.ok(tools.some(t => t.name === 'sculpt_terrace') && tools.some(t => t.name === 'get_selection'));
    assert.equal((await request(path + 'presence', {selection: []}, auth)).status, 403, 'only the browser reports presence');
    await ok(path + 'presence', {selection: [{kind: 'terrain', x: 3, y: 4}], region: [{x: 20, y: 20}, {x: 22, y: 21}]});
    const seen = await ok(path + 'run', {calls: [{name: 'get_browser_selection', input: {}}]}, auth);
    assert.deepEqual(JSON.parse(seen.results[0].content).region, {x1: 20, y1: 20, x2: 22, y2: 21, cells: 2});
    const mark = {name: 'set_annotation', input: {kind: 'chip', customTag: '东区', x: 20, y: 20}};
    const preview = await ok(path + 'run', {calls: [mark], preview: true}, auth);
    assert.equal(preview.committed, false);
    assert.equal((await request(path + 'run', {base: 1, calls: [mark, {name: 'place_object', input: {}}]}, auth)).status, 422);

    const events = new AbortController();
    const response = await fetch(origin + path + 'events', {headers: owner, signal: events.signal});
    const reader = response.body.getReader();
    const next = async (type) => {
      for (;;) {
        const text = new TextDecoder().decode((await reader.read()).value);
        for (const line of text.split('\n')) if (line.startsWith('data: ')) {const e = JSON.parse(line.slice(6)); if (e.type === type) return e;}
      }
    };
    assert.equal((await next('hello')).rev, 1);
    const batch = {base: 1, calls: [mark], request: randomUUID(), label: '标出东区'};
    const rival = {...batch, request: randomUUID()};
    const writes = await Promise.all([request(path + 'run', batch, auth), request(path + 'run', rival, auth)]);
    assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
    const winner = writes[0].status === 200 ? batch : rival;
    const pushed = await next('revision');
    assert.deepEqual([pushed.rev, pushed.actor, pushed.label], [2, 'api', '标出东区']);
    assert.equal((await ok(path + 'run', winner, auth)).replayed, true);
    events.abort();

    // CLI against the same server.
    const config = join(data, 'client.json'), env = {...process.env, PETIT_CONFIG: config};
    const cli = (...a) => execFileSync(process.execPath, ['selfhost/petit.mjs', ...a], {env, input: key, encoding: 'utf8'});
    cli('connect', origin, 'main');
    assert.equal(JSON.parse(cli('status')).revision, 2);
    assert.ok(JSON.parse(cli('maps')).some(m => m.id === 'main' && m.current));
    cli('image', join(data, 'preview.png'));
    assert.equal(readFileSync(join(data, 'preview.png')).toString('ascii', 1, 4), 'PNG');
    writeFileSync(join(data, 'calls.json'), JSON.stringify([{name: 'lay_route', input: {x1: 40, y1: 36, x2: 54, y2: 36}}]));
    assert.equal(JSON.parse(cli('apply', '2', '@' + join(data, 'calls.json'), '铺一条路')).revision, 3);
    assert.equal(JSON.parse(cli('history'))[0].label, '铺一条路');
    assert.equal(JSON.parse(cli('restore', '3', '1')).revision, 4);
    assert.equal(JSON.parse(cli('-m', blank.id, 'status')).title, '春日小镇');

    // Persistence across restarts; rotating credentials signs out sessions and old keys.
    await stop(); await start();
    assert.equal(JSON.parse(cli('export')).annotations, undefined);
    assert.equal((await request(path + 'meta')).status, 200, 'session survives restart');
    await stop(); key = randomUUID() + randomUUID(); hash = hashOf(password + '!'); await start();
    assert.equal((await request(path + 'meta', null, auth)).status, 401);
    assert.equal((await request(path + 'meta')).status, 401);
  } finally {await stop(); rmSync(data, {recursive: true, force: true});}
});

test('three-way merge keeps both sides and lets the canvas win overlaps', async () => {
  const {design} = await import('../dist-engine/engine.js');
  const {merge} = await import('../dist-engine/engine.js');
  const base = (await design(fixture(), [{name: 'set_annotation', input: {kind: 'chip', customTag: '起点', x: 10, y: 10}}], true)).file;
  const call = (name, input) => ({name, input});
  const mine = (await design(base, [call('paint_terrain', {shape: 'rect', x1: 40, y1: 30, x2: 44, y2: 32, terrain: 'water', elevation: 0}), call('place_object', {catalogId: 'flower-rose', x: 50, y: 41})], true)).file;
  const theirs = (await design(base, [call('lay_route', {x1: 60, y1: 36, x2: 70, y2: 36}), call('paint_terrain', {shape: 'rect', x1: 44, y1: 32, x2: 46, y2: 33, terrain: 'mountain', elevation: 2})], true)).file;
  const {file, overlaps} = merge(base, mine, theirs);
  assert.ok(overlaps >= 1, 'the shared corner cell was edited on both sides');
  const ids = new Set(file.objects.map(o => o.id));
  for (const o of [...mine.objects, ...theirs.objects]) assert.ok(ids.has(o.id), 'objects from both sides survive');
  const checked = await design(file, [call('get_annotations', {})], true);
  assert.ok(!checked.failed, 'merged file loads');
});

test('terrain, roads, moving a placed item and round-tripping a blueprint', async () => {
  const {design} = await import('../dist-engine/engine.js');
  const call = (name, input) => ({name, input});
  const first = await design(fixture(), [
    call('paint_terrain', {shape: 'rect', x1: 40, y1: 30, x2: 44, y2: 32, terrain: 'water', elevation: 0}),
    call('lay_route', {x1: 40, y1: 36, x2: 54, y2: 36}),
    call('place_object', {catalogId: 'flower-rose', x: 50, y: 41}),
  ], true);
  assert.ok(first.file, JSON.stringify(first.results));
  const rose = first.file.objects.find(o => o.catalogId === 'flower-rose');
  const second = await design(first.file, [
    call('move_object', {objectId: rose.id, x: 51, y: 41}),
    call('capture_blueprint', {x: 50, y: 40, w: 3, h: 3}),
    call('check_build', {x1: 38, y1: 28, x2: 55, y2: 45}),
  ], true);
  assert.ok(second.file, JSON.stringify(second.results));
  assert.equal(second.file.objects.find(o => o.id === rose.id).x, 51);
  const third = await design(second.file, [call('place_blueprint', {body: JSON.parse(second.results[1].content), x: 60, y: 40})], true);
  assert.ok(third.file, JSON.stringify(third.results));
  assert.equal(third.file.objects.filter(o => o.catalogId === 'flower-rose').length, 2);
});
