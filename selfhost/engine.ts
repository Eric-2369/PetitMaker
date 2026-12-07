import { wireSchemas, executeToolCall, TOOL_FACTS } from '../src/agent/tools';
import type { AgentToolDeps } from '../src/agent/tools';
import { annotationsOf } from '../src/core/model/annotations';
import { createGridState, type PlanetStart } from '../src/core/model/template';
import type { MacroCoord } from '../src/core/model/types';
import { MAP_LIST, getMapTemplate } from '../src/config/maps';
import { createDefaultRegistry } from '../src/rules';
import { createExecutor } from '../src/state/executor';
import { getAllItems } from '../src/state/catalog';
import { readMap, saveMap } from './map';
import { preview } from './preview';
import { decodePng } from './png';
import { readGlyph } from '../src/io/share/glyph/decode';
import { importFromPayload } from '../src/io/share/import';
import { decodeMapLinkCode, mapLinkCode } from '../src/io/share/link';

import { extras, extra } from './extra';

export { readMap, saveMap };
export { merge } from './merge';

/** What the browser last reported about its selection, so `get_selection` and region-aware tools work headless. */
export interface Presence {
  region?: MacroCoord[];
  selection?: ({ kind: 'object'; id: string } | { kind: 'terrain'; x: number; y: number })[];
}

// Tools that drive a live browser session (its undo stack, its panels, sub-agents) have no meaning here.
const sessionTools = new Set(['list_app_actions', 'run_app_action', 'delegate_task', 'update_plan', 'suggest_reply', 'undo', 'redo']);
export const schemas = [...extras, ...wireSchemas().filter(s => !sessionTools.has(s.name)).map(s => ({ ...s, access: TOOL_FACTS.access(s.name) }))];
const byName = new Map(schemas.map(s => [s.name, s]));

export function catalog(query: string) {
  const needle = query.trim().toLowerCase();
  return getAllItems().filter(i => [i.id, i.category, ...Object.values(i.name), ...(i.aliases ?? [])]
    .some(term => String(term).toLowerCase().includes(needle))).map(({id, name, category, width, height}) => ({id, name, category, width, height}));
}

export function templates() {
  return MAP_LIST.map(t => ({ id: t.id, name: t.name, width: t.width, height: t.height }));
}

/** A fresh map on a built-in planet, as the editor's New Map opens it. */
export function blank(templateId: string, start: PlanetStart) {
  const template = getMapTemplate(templateId);
  if (template.id !== templateId) throw new Error('未知星球 '+templateId);
  return saveMap(createGridState(template, start));
}

/** The map a share picture's code band or a share link carries, as a save file, with its own title. */
export async function fromShare(input: { png?: string; link?: string }) {
  let payload: Uint8Array | null = null;
  if (input.png) {
    const { rgba, width, height } = decodePng(Buffer.from(input.png, 'base64'));
    const read = readGlyph(rgba, width, height);
    if (!read.payload) throw new Error(read.found === 'newer' ? '这张分享图由更新版本的编辑器生成' : read.found === 'damaged' ? '找到了分享码，但已损坏无法恢复（图片可能被压缩或裁剪）' : '图片里没有找到地图分享码');
    payload = read.payload;
  } else if (input.link) {
    const text = input.link.trim();
    let code: string | null = text;
    try { code = mapLinkCode(new URL(text).search) ?? mapLinkCode(new URL(text).hash.replace(/^#/, '?')); } catch { /* a bare code */ }
    payload = code ? decodeMapLinkCode(code) : null;
    if (!payload) throw new Error('无法识别的分享链接');
  } else throw new Error('需要分享图或分享链接');
  const result = await importFromPayload(payload);
  if (!result.ok) throw new Error('分享码无法解析：' + result.error.message);
  return { file: saveMap(result.state), title: result.state.notes?.title || '', warnings: result.warnings.map(w => w.kind) };
}

/** A small top-down picture for the map gallery. */
export function thumbnail(file: unknown) {
  const state = readMap(file);
  return preview(state, { x: 0, y: 0, w: state.template.width, h: state.template.height }, 480);
}

export async function design(file: unknown, calls: {name: string; input?: Record<string, unknown>}[], writable: boolean, presence: Presence = {}) {
  const state = readMap(file);
  const executor = createExecutor(state, createDefaultRegistry());
  const selection = (presence.selection ?? []).filter(r => r.kind !== 'object' || state.objects.has(r.id));
  // The browser's painted region is reported by the selection tools only; it never silently fences
  // what an API call may touch, since the caller names its own coordinates.
  let reading = false;
  const deps: AgentToolDeps = {
    getState: () => state, getExecutor: () => executor, getRegion: () => (reading ? presence.region ?? [] : []),
    getSelectedBlock: () => selection.length === 1 ? selection[0]! : null,
    interfaceLanguage: () => 'zh', getProvenanceSource: id => ({provider: 'local', toolCallId: id}),
    editAnnotations(edit) {
      const notes = annotationsOf(state);
      if (notes.locked || !notes.visible) return false;
      Object.assign(notes, edit({ items: notes.items, customTags: notes.customTags ?? [] }));
      return true;
    },
  };
  const results = [];
  let changed = false;
  for (const call of calls) {
    const spec = byName.get(call?.name);
    if (!spec || (!writable && spec.access !== 'read')) throw new Error('未知工具：'+String(call?.name));
    reading = spec.name === 'get_selection' || spec.name === 'get_browser_selection';
    const result = extras.some(s => s.name === spec.name)
      ? await extra(spec.name, call.input ?? {}, deps, selection)
      : await executeToolCall({name: spec.name, input: call.input ?? {}, id: crypto.randomUUID()}, deps);
    results.push(result);
    if (result.isError) return { results, failed: true };
    changed ||= spec.access !== 'read';
  }
  return { results, file: changed ? saveMap(state) : undefined };
}
