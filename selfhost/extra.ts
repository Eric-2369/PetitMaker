import type { AgentToolDeps } from '../src/agent/tools';
import { runStrokeBody } from '../src/agent/tools/stroke';
import { moveObject } from '../src/tools/objects/actions';
import { captureBlueprint } from '../src/tools/blueprint/capture';
import { placeBlueprint } from '../src/tools/blueprint/place';
import { admitBlueprintBody, blueprintBodyJson } from '../src/io/blueprint/codec';
import type { PasteDoor } from '../src/tools/objects/arrangement';
import { preview } from './preview';

const integer = {type:'integer'}, str = {type:'string'};
function schema(name:string, description:string, access:'read'|'write', properties:Record<string,unknown>,required:string[]) {
  return {name,description,access,parameters:{type:'object',properties,required,additionalProperties:false}};
}
const rect={x:integer,y:integer,w:integer,h:integer};
export const extras = [
  schema('get_browser_selection','Everything the user has selected in the open web editor: every selected object (id, catalogId, position) and terrain block, plus the bounding box of the region painted for the assistant. Empty when nothing is selected or no browser is open.','read',{},[]),
  schema('map_image','Top-down PNG plan of terrain and object footprints. Optional crop in placement-grid cells.', 'read',rect,[]),
  schema('move_object','Move an object by ID with its riders using the editor placement rules.','write',{objectId:str,x:{type:'number'},y:{type:'number'}},['objectId','x','y']),
  schema('capture_blueprint','Capture a rectangle as a reusable blueprint body.','read',rect,Object.keys(rect)),
  schema('place_blueprint','Place a captured body at (x,y), with optional clockwise quarter turns and mirror. Reports skipped parts.','write',{body:{type:'object'},x:integer,y:integer,quarters:integer,mirror:{type:'boolean'}},['body','x','y']),
];
export async function extra(name:string, p:Record<string,unknown>, deps:AgentToolDeps, selection:readonly ({kind:'object';id:string}|{kind:'terrain';x:number;y:number})[] = []) {
  const state = deps.getState(), executor = deps.getExecutor();
  if(name==='get_browser_selection') {
    const objects=selection.flatMap(r=>r.kind==='object' && state.objects.get(r.id) ? [state.objects.get(r.id)!] : [])
      .map(({id,catalogId,position,rotation,elevation})=>({id,catalogId,x:position.x,y:position.y,rotation,elevation}));
    const terrain=selection.flatMap(r=>r.kind==='terrain' ? [{x:r.x,y:r.y}] : []);
    const region=deps.getRegion();
    const box=region.length ? {x1:Math.min(...region.map(c=>c.x)),y1:Math.min(...region.map(c=>c.y)),x2:Math.max(...region.map(c=>c.x)),y2:Math.max(...region.map(c=>c.y)),cells:region.length} : null;
    return {isError:false,content:JSON.stringify({objects,terrain,region:box})};
  }
  function coord(k:string, fallback?:number) {
    const n=p[k] ?? fallback;
    if (typeof n!=='number' || !Number.isFinite(n) || Math.abs(n)>8192 || (name!=='move_object' && !Number.isInteger(n))) throw Error('无效坐标 '+k);
    return n;
  }
  if(name==='move_object') {
    const obj=state.objects.get(String(p.objectId));
    if(!obj || obj.locked) throw Error('物件不存在或已锁定');
    const stroke=await runStrokeBody(deps,name,()=>moveObject(executor,state,obj,coord('x'),coord('y')));
    if('refusal' in stroke) return stroke.refusal;
    return {isError:!stroke.result.ok,content:JSON.stringify(stroke.result)};
  }
  if(name==='place_blueprint') {
    const body=admitBlueprintBody(p.body), quarters=coord('quarters',0);
    if(!body || quarters<0 || quarters>3 || (p.mirror!==undefined && typeof p.mirror!=='boolean')) throw Error('无效蓝图或方向');
    const door:PasteDoor={state,registry:executor.getRegistry(),execute:c=>executor.execute(c),beginStroke:()=>executor.beginStroke()};
    const stroke=await runStrokeBody(deps,name,()=>placeBlueprint(door,body,{at:{x:coord('x'),y:coord('y')},quarters:quarters as 0|1|2|3,mirror:p.mirror===true}));
    if('refusal' in stroke) return stroke.refusal;
    return {isError:!stroke.result.placed.length && !stroke.result.cells.length,content:JSON.stringify(stroke.result)};
  }
  const frame={x:coord('x',0),y:coord('y',0),w:coord('w',state.template.width),h:coord('h',state.template.height)};
  if(frame.w<1 || frame.h<1) throw Error('范围必须为正');
  if(name==='map_image') return {isError:false,content:'俯视示意图：地形与物件占地；红色为地标。',image:{dataUrl:preview(state,frame)}};
  const found=captureBlueprint(state,frame);
  return 'refusal' in found ? {isError:true,content:found.refusal} : {isError:false,content:JSON.stringify(blueprintBodyJson(found.body))};
}
