// The map gallery: every cloud map as a card, live while the page is open.
const $ = id => document.getElementById(id);
const grid = $('grid'), toastBox = $('toast');
let trash = false, maps = [], planets = [];

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (res.status === 401) {location.href = '/login'; throw Error('需要登录');}
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Error(data.error || '请求失败');
  return data;
}
function toast(text) {
  toastBox.textContent = text;
  toastBox.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toastBox.classList.remove('show'), 2600);
}
const relative = new Intl.RelativeTimeFormat('zh', {numeric: 'auto'});
function ago(stamp) {
  if (!stamp) return '';
  const s = (new Date(stamp).getTime() - Date.now()) / 1000;
  for (const [unit, size] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]])
    if (Math.abs(s) >= size) return relative.format(Math.round(s / size), unit);
  return '刚刚';
}
const who = actor => actor === 'api' ? '本地助手' : '网页';
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(c => c !== null && c !== undefined));
  return node;
}

function render() {
  $('heading').firstChild.textContent = trash ? '回收站' : '我的地图';
  $('count').textContent = maps.length ? maps.length + ' 张地图' : '　';
  $('trash').classList.toggle('on', trash);
  $('trash').textContent = trash ? '返回地图' : '回收站';
  $('create').hidden = $('import').hidden = trash;
  grid.replaceChildren();
  if (!trash) {
    const add = el('button', {className: 'new', type: 'button'}, el('b', {textContent: '＋'}), '新建地图');
    add.onclick = openCreate;
    grid.append(add);
  }
  if (!maps.length && trash) grid.append(el('p', {className: 'empty', textContent: '回收站是空的'}));
  for (const m of maps) {
    const img = el('img', {alt: '', loading: 'lazy', decoding: 'async', src: `/api/maps/${m.id}/thumb?rev=${m.revision}`});
    img.onload = () => img.classList.add('ready');
    const thumb = el('div', {className: 'thumb'}, img, m.viewers ? el('span', {className: 'live', textContent: '编辑器打开中'}) : null);
    const meta = trash ? `删除于 ${ago(m.deleted)}` : `v${m.revision} · ${ago(m.updated)} · ${who(m.actor)}${m.label ? '：' + m.label : ''}`;
    const more = el('button', {className: 'more', type: 'button', textContent: '⋯', title: '更多操作', ariaLabel: '更多操作'});
    const card = el('div', {className: 'card', tabIndex: 0, role: 'link', ariaLabel: m.title},
      thumb, el('div', {className: 'info'}, el('div', {className: 'title', textContent: m.title}), el('div', {className: 'meta', textContent: meta, title: meta})), more);
    const open = () => {if (!trash) location.href = '/m/' + m.id;};
    card.onclick = e => {if (!more.contains(e.target)) open();};
    card.onkeydown = e => {if (e.key === 'Enter' && e.target === card) open();};
    more.onclick = e => {e.stopPropagation(); menu(more, m);};
    grid.append(card);
  }
}

let openMenu;
function closeMenu() {openMenu?.remove(); openMenu = undefined;}
document.addEventListener('click', closeMenu);
document.addEventListener('keydown', e => {if (e.key === 'Escape') closeMenu();});
function menu(anchor, m) {
  closeMenu();
  const items = trash ? [['恢复', () => act(`/api/maps/${m.id}/undelete`, {}, '已恢复「' + m.title + '」')]] : [
    ['打开', () => {location.href = '/m/' + m.id;}],
    ['重命名', () => rename(m)],
    ['复制一份', () => duplicate(m)],
    ['导出 JSON', () => download(m)],
    ['移到回收站', () => act(`/api/maps/${m.id}/delete`, {}, '「' + m.title + '」已移到回收站'), 'danger'],
  ];
  openMenu = el('div', {className: 'menu', role: 'menu'}, ...items.map(([text, run, cls]) => {
    const b = el('button', {type: 'button', textContent: text, className: cls || '', role: 'menuitem'});
    b.onclick = e => {e.stopPropagation(); closeMenu(); run();};
    return b;
  }));
  document.body.append(openMenu);
  const r = anchor.getBoundingClientRect(), w = openMenu.offsetWidth, h = openMenu.offsetHeight;
  openMenu.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.right - w)) + 'px';
  openMenu.style.top = (r.bottom + h + 8 > innerHeight ? r.top - h - 6 : r.bottom + 6) + 'px';
  openMenu.querySelector('button').focus();
}
async function act(path, body, done) {
  try {await api(path, body); toast(done); await load();} catch (e) {toast(e.message);}
}

function ask(heading, value, hint = '') {
  const dialog = $('nameDialog'), input = dialog.querySelector('input');
  $('nameHeading').textContent = heading;
  $('nameHint').textContent = hint;
  input.value = value;
  dialog.returnValue = '';
  dialog.showModal();
  input.select();
  return new Promise(done => dialog.addEventListener('close', () => done(dialog.returnValue === 'ok' ? input.value.trim() : null), {once: true}));
}
async function rename(m) {
  const title = await ask('重命名', m.title);
  if (title && title !== m.title) act(`/api/maps/${m.id}/meta`, {title}, '已重命名');
}
async function duplicate(m) {
  const title = await ask('复制地图', m.title + ' 副本', '复制当前版本，历史记录从新地图的 v1 开始。');
  if (title) act('/api/maps', {from: m.id, title}, '已复制');
}
async function download(m) {
  try {
    const {file} = await api(`/api/maps/${m.id}/file`);
    const a = el('a', {href: URL.createObjectURL(new Blob([JSON.stringify(file)], {type: 'application/json'})), download: m.title.replace(/[\\/:*?"<>|]/g, '_') + '.json'});
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } catch (e) {toast(e.message);}
}

let chosenPlanet = 'hexia', chosenStart = 'original';
async function openCreate() {
  const dialog = $('newDialog'), box = $('planets');
  if (!planets.length) planets = await api('/api/templates').catch(() => []);
  box.replaceChildren(...planets.map(p => {
    const b = el('button', {type: 'button', className: 'planet'}, el('img', {src: p.image, alt: ''}), (p.name.zh || p.name.en) + ' · ' + p.name.en);
    b.setAttribute('aria-pressed', String(p.id === chosenPlanet));
    b.onclick = () => {chosenPlanet = p.id; for (const x of box.children) x.setAttribute('aria-pressed', String(x === b));};
    return b;
  }));
  dialog.querySelector('input').value = '';
  dialog.returnValue = '';
  dialog.showModal();
}
for (const b of $('start').children) b.onclick = () => {
  chosenStart = b.dataset.start;
  for (const x of $('start').children) x.setAttribute('aria-pressed', String(x === b));
};
$('newDialog').addEventListener('close', async () => {
  const dialog = $('newDialog');
  if (dialog.returnValue !== 'ok') return;
  try {
    const m = await api('/api/maps', {title: dialog.querySelector('input').value, template: chosenPlanet, start: chosenStart});
    location.href = '/m/' + m.id;
  } catch (e) {toast(e.message);}
});
$('create').onclick = openCreate;
$('import').onclick = () => {
  const dialog = $('linkDialog');
  dialog.querySelector('input').value = '';
  dialog.returnValue = '';
  dialog.showModal();
};
$('pickFile').onclick = () => {$('linkDialog').close(); $('file').click();};
$('linkDialog').addEventListener('close', () => {
  const link = $('linkDialog').querySelector('input').value.trim();
  if ($('linkDialog').returnValue === 'ok' && link) importText(link);
});
$('file').onchange = () => {
  const f = $('file').files[0];
  $('file').value = '';
  if (f) importFile(f);
};

function busy(text) {
  const layer = el('div', {className: 'busy'}, el('div', {textContent: text}));
  document.body.append(layer);
  return () => layer.remove();
}
async function created(body, label) {
  const done = busy(label);
  try {
    const m = await api('/api/maps', body);
    location.href = '/m/' + m.id;
  } catch (e) {done(); toast(e.message);}
}
/** A share picture as PNG bytes: PNGs go as they are; anything else is redrawn onto a canvas. */
async function pngBase64(file) {
  let blob = file;
  if (file.type !== 'image/png' || file.size > 20 * 1024 * 1024) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, Math.sqrt(16e6 / (bitmap.width * bitmap.height)));
    const canvas = el('canvas', {width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale)});
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    blob = await new Promise(ok => canvas.toBlob(ok, 'image/png'));
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}
async function importFile(f) {
  if (trash) {trash = false; load();}
  if (f.type.startsWith('image/')) {
    let image;
    try {image = await pngBase64(f);} catch {return toast('无法读取这张图片');}
    return created({image}, '正在识别分享图…');
  }
  let file;
  try {file = JSON.parse(await f.text());} catch {return toast('不是地图 JSON，也不是图片');}
  const title = await ask('导入地图', (f.name || '').replace(/\.json$/i, '').slice(0, 60) || '导入的地图');
  if (title) created({title, file}, '正在导入…');
}
function importText(text) {
  if (/^\s*\{/.test(text)) {
    try {return created({title: '粘贴的地图', file: JSON.parse(text)}, '正在导入…');} catch {return toast('粘贴的内容不是有效的地图 JSON');}
  }
  created({link: text}, '正在识别分享链接…');
}
document.addEventListener('paste', e => {
  if (e.target instanceof HTMLInputElement || document.querySelector('dialog[open]')) return;
  const file = [...e.clipboardData.files].find(f => f.type.startsWith('image/') || f.name.endsWith('.json'));
  const text = e.clipboardData.getData('text/plain').trim();
  if (file) {e.preventDefault(); importFile(file);}
  else if (text && (/^https?:\/\//.test(text) || /^\s*\{/.test(text))) {e.preventDefault(); importText(text);}
});
let dragDepth = 0;
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', e => {if (hasFiles(e)) {dragDepth++; $('drop').classList.add('on');}});
addEventListener('dragleave', e => {if (hasFiles(e) && --dragDepth <= 0) {dragDepth = 0; $('drop').classList.remove('on');}});
addEventListener('dragover', e => {if (hasFiles(e)) e.preventDefault();});
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; $('drop').classList.remove('on');
  const f = e.dataTransfer.files[0];
  if (f) importFile(f);
});
$('trash').onclick = () => {trash = !trash; load();};

async function load() {
  try {maps = await api('/api/maps' + (trash ? '?deleted=1' : '')); render();} catch (e) {toast(e.message);}
}
let pending;
function refreshSoon() {clearTimeout(pending); pending = setTimeout(load, 400);}
const events = new EventSource('/api/events');
events.onmessage = e => {if (JSON.parse(e.data).type !== 'hello' && JSON.parse(e.data).type !== 'presence') refreshSoon();};
setInterval(() => {if (!document.hidden) render();}, 60000);
document.addEventListener('visibilitychange', () => {if (!document.hidden) load();});
load();
