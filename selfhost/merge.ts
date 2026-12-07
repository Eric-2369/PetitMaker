/**
 * Three-way merge of two edits of one save file, so the browser and a local agent can work on the
 * same map at once. Terrain merges cell by cell, objects and planning notes by id, everything else
 * section by section. Where both sides changed the same thing, `mine` (the person at the canvas)
 * wins; the other version stays in the cloud history.
 */
import { rleDecode, rleEncode } from '../src/core/base/rle';

type Json = Record<string, unknown>;
type Keyed = { id: string } & Json;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface Merge { file: Json; overlaps: number }

export function merge(base: Json, mine: Json, theirs: Json): Merge {
  let overlaps = 0;
  // A side that changed planet replaced the whole map; nothing below lines up across planets.
  if (mine.templateId !== base.templateId) return { file: mine, overlaps: 1 };
  if (theirs.templateId !== base.templateId) return { file: same(mine, base) ? theirs : mine, overlaps: same(mine, base) ? 0 : 1 };

  function pick<T>(b: T, m: T, t: T): T {
    if (same(b, m)) return t;
    if (!same(b, t) && !same(m, t)) overlaps++;
    return m;
  }
  function byId(b: unknown, m: unknown, t: unknown): Keyed[] {
    const list = (v: unknown) => (Array.isArray(v) ? v : []) as Keyed[];
    const B = new Map(list(b).map(o => [o.id, o])), M = new Map(list(m).map(o => [o.id, o]));
    const out = new Map(list(t).map(o => [o.id, o]));
    for (const [id, o] of M) {
      const was = B.get(id);
      if (was && same(was, o)) continue;
      const now = out.get(id);
      if (now && !same(now, was) && !same(now, o)) overlaps++;
      out.set(id, o);
    }
    for (const [id, was] of B) {
      if (M.has(id)) continue;
      const now = out.get(id);
      if (now && !same(now, was)) overlaps++;
      out.delete(id);
    }
    return [...out.values()];
  }

  const file: Json = { ...theirs };
  const special = new Set(['cells', 'objects', 'annotations', 'provenance', 'metadata', 'manifest']);
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)])) {
    if (special.has(key)) continue;
    const value = pick(base[key], mine[key], theirs[key]);
    if (value === undefined) delete file[key]; else file[key] = value;
  }

  if (typeof base.cells === 'string' && typeof mine.cells === 'string' && typeof theirs.cells === 'string') {
    const b = rleDecode(base.cells), m = rleDecode(mine.cells), t = rleDecode(theirs.cells);
    if (b.length === m.length && m.length === t.length) {
      for (let i = 0; i < m.length; i++) {
        if (m[i] === b[i]) continue;
        if (t[i] !== b[i] && t[i] !== m[i]) overlaps++;
        t[i] = m[i]!;
      }
      file.cells = rleEncode(t);
    } else file.cells = pick(base.cells, mine.cells, theirs.cells);
  }

  file.objects = byId(base.objects, mine.objects, theirs.objects);

  const notes = (v: unknown) => (v && typeof v === 'object' ? v : {}) as Json;
  const [nb, nm, nt] = [notes(base.annotations), notes(mine.annotations), notes(theirs.annotations)];
  if (base.annotations || mine.annotations || theirs.annotations) {
    const merged: Json = { ...nt };
    for (const key of new Set([...Object.keys(nb), ...Object.keys(nm), ...Object.keys(nt)])) {
      merged[key] = key === 'items' || key === 'customTags' ? byId(nb[key], nm[key], nt[key]) : pick(nb[key], nm[key], nt[key]);
    }
    file.annotations = merged;
  }

  // The provenance ledger numbers its entries per map, so two appended histories cannot be spliced;
  // keep whichever side added to it, the cloud's when both did.
  const prov = same(base.provenance, theirs.provenance) ? mine.provenance : theirs.provenance;
  if (prov === undefined) delete file.provenance; else file.provenance = prov;
  return { file, overlaps };
}

/** Terrain cell indices and object ids that differ between two versions, for highlighting a remote edit. */
export function changes(before: Json, after: Json): { cells: number[]; objects: string[] } {
  const cells: number[] = [];
  if (typeof before.cells === 'string' && typeof after.cells === 'string' && before.templateId === after.templateId) {
    const a = rleDecode(before.cells), b = rleDecode(after.cells);
    if (a.length === b.length) for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) cells.push(i);
  }
  const was = new Map(((before.objects ?? []) as Keyed[]).map(o => [o.id, o]));
  const objects = ((after.objects ?? []) as Keyed[]).filter(o => !same(was.get(o.id), o)).map(o => o.id);
  return { cells, objects };
}
