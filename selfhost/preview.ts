import { deflateSync } from 'node:zlib';
import { crc32 } from '../src/core/base/crc32';
import { ELEVATION_COLORS, WATER_COLOR, ZONE_COLORS } from '../src/core/model/palette';
import { terrainCellRect } from '../src/core/grid/grid-convert';
import { objectRect } from '../src/state/object-geometry';
import { getCatalogItem } from '../src/state/catalog';
import type { GridState } from '../src/core/model/types';
import type { Rect } from '../src/core/grid/rect';

function chunk(name:string, bytes:Buffer) {
  const block = Buffer.alloc(bytes.length+12);
  block.writeUInt32BE(bytes.length);
  block.write(name,4);
  bytes.copy(block,8);
  block.writeUInt32BE(crc32(block.subarray(4,-4)),block.length-4);
  return block;
}
/** Orthographic planning image in placement-grid coordinates. */
const rgb = (hex:string|undefined, fallback:number) => hex && /^#[0-9a-f]{6}$/i.test(hex) ? parseInt(hex.slice(1),16) : fallback;
export function preview(state:GridState, area:Rect, longest = 1000) {
  const scale = Math.min(12, longest/Math.max(area.w,area.h));
  const w = Math.max(1,Math.ceil(area.w*scale)), h = Math.max(1,Math.ceil(area.h*scale));
  const stride = 1+3*w, pixels = Buffer.alloc(h*stride);
  const sea = rgb(ZONE_COLORS[0],0x97e1ff);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) pixels.writeUIntBE(sea,y*stride+1+3*x,3);
  function paint(rect:Rect, fill:number) {
    const left = Math.max(0,Math.round((rect.x-area.x)*scale)), right = Math.min(w,Math.round((rect.x+rect.w-area.x)*scale));
    const top = Math.max(0,Math.round((rect.y-area.y)*scale)), bottom = Math.min(h,Math.round((rect.y+rect.h-area.y)*scale));
    for(let y=top;y<bottom;y++) for(let x=left;x<right;x++) pixels.writeUIntBE(fill,y*stride+1+3*x,3);
  }
  for(const [y,row] of state.cells.entries()) for(const [x,c] of row.entries()) {
    const t=c.terrain;
    paint(terrainCellRect({x,y}), t?.type===2 ? rgb(WATER_COLOR,0x4dadd3)
      : t?.type===1 ? rgb(ELEVATION_COLORS[Math.min(ELEVATION_COLORS.length-1,t.elevation)],0x73995b) : rgb(ZONE_COLORS[c.zone],0x90d2de));
  }
  for(const o of state.objects.values()) {
    const color = getCatalogItem(o.catalogId)?.iconColor;
    paint(objectRect(o), o.locked ? 0xb6513d : rgb(color,0x997952));
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w); header.writeUInt32BE(h,4); header[8]=8; header[9]=2;
  return 'data:image/png;base64,'+Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}
