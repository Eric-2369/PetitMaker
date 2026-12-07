import { parseSave } from '../src/io/save/parse';
import { loadParsedSave } from '../src/io/import/open-save';
import { buildSaveFile } from '../src/io/save/json-codec';
import { applyOptionalSections } from '../src/io/import/sections-restore';
import type { GridState } from '../src/core/model/types';

export function readMap(file: unknown) {
  const { state, cleared } = loadParsedSave(parseSave(file));
  if (cleared.report) throw new Error('请先在编辑器导入并完成地标修复');
  applyOptionalSections(file, { state, executor: null, setCamera: () => {},
    setLayerLocked: layer => state.lockedLayers.add(layer) });
  return state;
}

export function saveMap(state: GridState) {
  return { ...buildSaveFile(state), generation: state.generation,
    session: { v: 1, lockedLayers: [...state.lockedLayers] } };
}
