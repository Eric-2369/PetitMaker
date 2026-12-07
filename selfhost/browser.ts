/**
 * The editor's side of the cloud: on /m/<id> the canvas is that cloud map. Local edits are saved a
 * moment after each stroke, remote revisions (a local agent, another tab) arrive over SSE and are
 * installed with the camera kept, and simultaneous edits are merged three-way (see merge.ts).
 * Unsaved work is mirrored to localStorage so a closed tab loses nothing.
 */
import { useEditorStore } from '../src/state/store';
import { createDefaultRegistry } from '../src/rules';
import { host } from '../src/editor/host/host';
import { parkCameras } from '../src/view/shared/viewport/parked-camera';
import { declineRestoreOffer } from '../src/editor/session/restore';
import { assistantJobRunning } from '../src/agent/boot';
import { regionOf } from '../src/state/editing/region';
import { writePref } from '../src/platform/storage/prefs';
import { showToast } from '../src/platform/channels/toast-bus';
import { resolveHistoryFlash } from '../src/view/shared/overlay/error-flash';
import type { CellSet } from '../src/core/grid/grids';
import type { GridState } from '../src/core/model/types';
import { readMap, saveMap } from './map';
import { merge, changes } from './merge';

type Json = Record<string, unknown>;
export type Phase = 'loading' | 'synced' | 'dirty' | 'saving' | 'offline' | 'paused' | 'error' | 'deleted';
export interface Cloud {
  id: string; title: string; rev: number; phase: Phase; note: string;
  viewers: number; remote?: { rev: number; actor: string; label: string };
}
export interface HistoryEntry { rev: number; actor: string; stamp: string; label: string }

const id = /^\/m\/([a-zA-Z0-9_-]{1,64})$/.exec(location.pathname)?.[1] ?? '';
let cloud: Cloud = { id, title: '', rev: 0, phase: 'loading', note: '正在打开云端地图…', viewers: 0 };
const watchers = new Set<() => void>();
function set(patch: Partial<Cloud>) {
  cloud = { ...cloud, ...patch };
  for (const w of watchers) w();
}
export const cloudStore = {
  get: () => cloud,
  subscribe(w: () => void) { watchers.add(w); return () => { watchers.delete(w); }; },
};

async function api<T = Json>(path: string, body?: unknown): Promise<T> {
  const res = await fetch('/api/maps/' + id + '/' + path, body === undefined ? {}
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401) { location.href = '/login?next=' + encodeURIComponent(location.pathname); throw new Error('登录已过期'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || '请求失败'), { status: res.status });
  return data as T;
}

const store = () => useEditorStore.getState();
/** The map as the cloud stores it, minus the clock fields every export stamps. */
function canonical(file: Json): string {
  const copy = { ...file, metadata: { ...(file.metadata as Json), savedAt: '' } } as Json;
  if (copy.manifest) copy.manifest = { ...(copy.manifest as Json), exportedAt: '' };
  return JSON.stringify(copy);
}
let lastParts: unknown[] = [], lastText = '';
function snapshot(grid: GridState): string {
  const parts = [grid, grid.cellsVersion, grid.objectsVersion, store().annotationsEpoch, grid.annotations?.locked, grid.annotations?.visible,
    grid.notes, grid.groups, grid.generation, [...grid.lockedLayers].join(), grid.imageAttribution, grid.provenance?.ledger?.length];
  if (parts.length === lastParts.length && parts.every((v, i) => v === lastParts[i])) return lastText;
  lastParts = parts;
  lastText = canonical(saveMap(grid) as unknown as Json);
  return lastText;
}
/** Sessions that borrow the canvas for something other than this map. */
function borrowed(): string {
  const s = store();
  if (s.planetSession) return '星球编辑中，结束后继续同步';
  if (s.repairSession) return '地标修复中，结束后继续同步';
  if (s.tourBorrow) return '导览中，结束后继续同步';
  return '';
}
const pointers = new Set<number>();
addEventListener('pointerdown', e => pointers.add(e.pointerId), true);
for (const t of ['pointerup', 'pointercancel'] as const) addEventListener(t, e => { pointers.delete(e.pointerId); soon(350); }, true);
addEventListener('blur', () => pointers.clear());
const editing = () => pointers.size > 0 || !!store().annotationDraft || assistantJobRunning() || !!borrowed();

// The cloud version the canvas was last reconciled with.
let base: { rev: number; file: Json; text: string } | null = null;
let notified = 0, busy = false, again = false;
const remoteInfo = new Map<number, { actor: string; label: string }>();
const draftKey = 'petitmaker.cloud.draft.' + id;

function install(file: Json, rev: number, flashFrom?: Json) {
  const next = readMap(file);
  const locks = [...next.lockedLayers];
  const live = store().gridState;
  if (live && live.template.id === next.template.id) parkCameras(next, { view2d: host.camera.get2d(), view3d: host.camera.get3d() });
  declineRestoreOffer();
  store().loadMap(next, createDefaultRegistry());
  for (const layer of locks) store().setLayerLocked(layer, true);
  base = { rev, file, text: snapshot(store().gridState!) };
  if (flashFrom) flash(flashFrom, file, next);
}
function flash(before: Json, after: Json, grid: GridState) {
  const diff = changes(before, after);
  const width = grid.template.width;
  const cells = diff.cells.map(i => ({ x: i % width, y: Math.floor(i / width) }));
  const objects = diff.objects.flatMap(o => grid.objects.get(o) ?? []);
  if (!cells.length && !objects.length) return;
  const sets = [{ grid: 'terrain', cells }] as unknown as CellSet[];
  setTimeout(() => { if (store().gridState === grid) host.feedback.flash(resolveHistoryFlash(sets, objects)); }, 450);
}
function saveDraft(text: string) {
  try { localStorage.setItem(draftKey, JSON.stringify({ base: base?.rev, file: text })); } catch { /* storage full or disabled */ }
}
function clearDraft() { try { localStorage.removeItem(draftKey); } catch { /* ignore */ } }

let timer: ReturnType<typeof setTimeout> | undefined;
function soon(ms = 700) { clearTimeout(timer); timer = setTimeout(() => void tick(), ms); }

async function tick(): Promise<void> {
  if (!base || cloud.phase === 'deleted') return;
  if (busy) { again = true; return; }
  const grid = store().gridState;
  const paused = borrowed();
  if (paused || !grid) { set({ phase: 'paused', note: paused || '等待地图' }); return; }
  busy = true;
  try {
    const text = snapshot(grid);
    const dirty = text !== base.text;
    if (dirty) saveDraft(text);
    if (!dirty && notified <= base.rev) { clearDraft(); set({ phase: 'synced', rev: base.rev, note: '' }); return; }
    if (editing()) { if (dirty) set({ phase: 'dirty', note: '' }); soon(800); return; }
    if (!dirty) {
      // Nothing local: take the newer cloud version.
      const latest = await api<{ revision: number; file: Json }>('file');
      if (editing() || snapshot(store().gridState!) !== base.text) { soon(); return; }
      const before = base.file;
      install(latest.file, latest.revision, before);
      announce(latest.revision);
      set({ phase: 'synced', rev: latest.revision, note: '' });
      return;
    }
    set({ phase: 'saving', note: '' });
    if (notified <= base.rev) {
      try {
        const r = await api<{ revision: number }>('save', { base: base.rev, request: crypto.randomUUID(), file: JSON.parse(text) });
        base = { rev: r.revision, file: JSON.parse(text), text };
        notified = Math.max(notified, r.revision);
        if (snapshot(store().gridState!) === text) clearDraft();
        set({ phase: 'synced', rev: r.revision, note: '' });
        again = true;
        return;
      } catch (e) {
        if ((e as { status?: number }).status !== 409) throw e;
        notified = Math.max(notified, base.rev + 1);
      }
    }
    // Both sides moved: merge mine onto the cloud's latest and save the result.
    const latest = await api<{ revision: number; file: Json }>('file');
    if (editing() || snapshot(store().gridState!) !== text) { again = true; return; }
    const mine = JSON.parse(text) as Json;
    const merged = merge(base.file, mine, latest.file);
    const r = await api<{ revision: number }>('save', { base: latest.revision, request: crypto.randomUUID(), file: merged.file, label: '网页编辑（与 v' + latest.revision + ' 合并）' });
    if (editing() || snapshot(store().gridState!) !== text) {
      // The canvas moved on during the save; rebase it next round against what we just stored.
      base = { rev: r.revision, file: merged.file, text: canonical(merged.file) };
      again = true; return;
    }
    install(merged.file, r.revision, mine);
    notified = Math.max(notified, r.revision);
    clearDraft();
    announce(latest.revision);
    set({ phase: 'synced', rev: r.revision, note: merged.overlaps ? `已合并，${merged.overlaps} 处同时修改以你的为准` : '已与远端修改合并' });
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 410) set({ phase: 'deleted', note: '这张地图已被移到回收站' });
    else set({ phase: status ? 'error' : 'offline', note: e instanceof Error ? e.message : '同步失败' });
    soon(status ? 6000 : 3000);
  } finally {
    busy = false;
    if (again) { again = false; soon(150); }
  }
}
function announce(rev: number) {
  const info = remoteInfo.get(rev);
  if (info?.actor === 'api') {
    set({ remote: { rev, ...info } });
    showToast('本地助手 · ' + info.label + ' · v' + rev, 'info');
  }
}

// ---- presence: what the person at the canvas has selected, for the agent's get_selection ----
let lastPresence = '', lastInputs: unknown[] = [];
let presenceTimer: ReturnType<typeof setTimeout> | undefined;
function reportPresence() {
  const s = store();
  const inputs = [s.selection, s.regions, s.gridState];
  if (inputs.every((v, i) => v === lastInputs[i])) return;
  lastInputs = inputs;
  const region = regionOf(s, 'agent').length ? regionOf(s, 'agent') : regionOf(s, 'blueprint').length ? regionOf(s, 'blueprint') : regionOf(s, 'generator');
  const body = JSON.stringify({ selection: s.selection, region: region.map(c => ({ x: c.x, y: c.y })) });
  if (body === lastPresence) return;
  lastPresence = body;
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => {
    void fetch('/api/maps/' + id + '/presence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch(() => { lastPresence = ''; });
  }, 400);
}

// ---- live events ----
function listen() {
  const events = new EventSource('/api/maps/' + id + '/events');
  events.onmessage = e => {
    const ev = JSON.parse(e.data) as { type: string; rev?: number; actor?: string; label?: string; title?: string; viewers?: number };
    if (ev.type === 'hello' || ev.type === 'revision') {
      if (ev.type === 'revision') remoteInfo.set(ev.rev!, { actor: ev.actor!, label: ev.label! });
      notified = Math.max(notified, ev.rev ?? 0);
      if (cloud.phase === 'offline') set({ phase: 'synced', note: '' });
      soon(ev.type === 'hello' ? 200 : 60);
    } else if (ev.type === 'meta') { set({ title: ev.title! }); document.title = ev.title + ' · PetitMaker'; }
    else if (ev.type === 'viewers') set({ viewers: ev.viewers! });
    else if (ev.type === 'deleted') set({ phase: 'deleted', note: '这张地图已被移到回收站' });
    else if (ev.type === 'created' && cloud.phase === 'deleted') { set({ phase: 'synced', note: '' }); soon(); }
  };
  events.onerror = () => { if (cloud.phase !== 'deleted') set({ phase: 'offline', note: '连接中断，正在重连' }); };
}

export async function history(offset = 0) { return api<HistoryEntry[]>('history?offset=' + offset); }
export async function restore(rev: number) {
  await flush();
  await api('restore', { base: base!.rev, rev, request: crypto.randomUUID() });
  notified = Math.max(notified, base!.rev + 1);
  soon(0);
}
export async function rename(title: string) {
  const m = await api<{ title: string }>('meta', { title });
  set({ title: m.title });
}
export async function flush() {
  for (let i = 0; i < 20 && (busy || cloud.phase === 'saving' || cloud.phase === 'dirty' || (base && snapshot(store().gridState!) !== base.text)); i++) {
    if (!busy) void tick();
    await new Promise(r => setTimeout(r, 250));
  }
}
export function exportFile() {
  const blob = new Blob([JSON.stringify(saveMap(store().gridState!))], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: (cloud.title || id).replace(/[\\/:*?"<>|]/g, '_') + '.json' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function boot() {
  if (!id) { location.replace('/'); return; }
  // The gallery already asked how the map starts; the editor's own first-visit question would
  // replace a fresh cloud map.
  writePref('newMapStart', store().newMapStart);
  useEditorStore.subscribe(s => { if (s.modals.startChoice) s.setModal('startChoice', false); });
  while (!store().gridState) await new Promise(r => setTimeout(r, 100));
  try {
    const [meta, latest] = await Promise.all([api<{ title: string; revision: number; viewers: number }>('meta'), api<{ revision: number; file: Json }>('file')]);
    document.title = meta.title + ' · PetitMaker';
    set({ title: meta.title, viewers: meta.viewers });
    let draft: { base?: number; file?: string } | null = null;
    try { draft = JSON.parse(localStorage.getItem(draftKey) || 'null'); } catch { draft = null; }
    if (draft?.file && draft.base && draft.base <= latest.revision) {
      // Unsaved work from a closed tab: put it back on its own base and let the sync loop merge it.
      const was = draft.base === latest.revision ? latest : await api<{ revision: number; file: Json }>('file?rev=' + draft.base);
      install(JSON.parse(draft.file), was.revision);
      base = { rev: was.revision, file: was.file, text: canonical(saveMap(readMap(was.file)) as unknown as Json) };
      showToast('已恢复上次未保存的修改，正在同步', 'info');
    } else {
      clearDraft();
      install(latest.file, latest.revision);
    }
    notified = Math.max(notified, latest.revision);
    set({ phase: 'synced', rev: base!.rev, note: '' });
  } catch (e) {
    set({ phase: 'error', note: e instanceof Error ? e.message : '打开失败' });
    return;
  }
  listen();
  useEditorStore.subscribe(() => { soon(); reportPresence(); });
  setInterval(() => { if (!document.hidden) void tick(); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) soon(0); });
  addEventListener('beforeunload', e => {
    const grid = store().gridState;
    if (busy || (base && grid && !borrowed() && snapshot(grid) !== base.text)) { saveDraft(snapshot(grid!)); e.preventDefault(); }
  });
  void import('./CloudBar').then(m => m.mount());
}
void boot();
