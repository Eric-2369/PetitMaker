#!/usr/bin/env node
// Local client for a private PetitMaker host: everything the editor can do to a cloud map, by API key.
import { readFileSync, mkdirSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const usage = `用法: petit [-m 地图ID] 命令 [参数]

连接
  connect URL [MAP]          从标准输入读取 API Key，存入本机私有配置（0600）；MAP 为默认地图
  use MAP                    切换默认地图
地图库
  maps [--deleted]           列出地图（ID、名称、版本、最后修改、是否有网页在看）
  create [名称] [--template hexia|tafa] [--flat] [--file 地图.json] [--image 分享图.png] [--link 分享链接] [--from 地图ID] [--id 自定义ID]
  rename 名称                重命名当前地图
  delete | undelete          移到回收站 / 从回收站恢复
  templates                  可用星球
当前地图
  status                     版本、名称、网页观看数
  selection                  网页里当前选中的物件/地块和给助手圈的区域
  history [OFFSET]           历史版本
  export [REV]               输出地图 JSON
  image 输出.png [JSON]       俯视示意图；可选裁剪 {x,y,w,h}
  thumb 输出.png              地图库缩略图
  tools [NAME]               列出工具 / 查看某个工具的参数
  catalog [关键词]            物件目录搜索
  read TOOL [JSON]           运行一个只读工具
  preview CALLS              在临时副本上预演一批操作（不需要版本号）
  apply BASE CALLS [说明]     按版本提交一批操作；说明会显示在历史和网页提示里
  import BASE FILE [说明]     用整张地图文件提交新版本
  restore BASE REV           把历史版本恢复为新版本
  watch                      持续输出实时事件（网页保存、选区变化…），Ctrl+C 结束
JSON 参数可以是字面量、@文件 或 -（标准输入）。CALLS 形如 [{"name":"lay_route","input":{…}}]。
环境变量: PETIT_CONFIG 配置路径，PETIT_MAP 临时指定地图，PETIT_REQUEST_ID 固定写请求 ID。`;

let argv = process.argv.slice(2);
let mapFlag;
const mi = argv.findIndex(a => a === '-m' || a === '--map');
if (mi >= 0) {mapFlag = argv[mi + 1]; argv.splice(mi, 2);}
const [command, ...args] = argv;
const config = process.env.PETIT_CONFIG || join(homedir(), '.config', 'petitmaker', 'connection.json');
const idPattern = /^[a-zA-Z0-9_-]{1,64}$/;

function originOf(raw) {
  const u = new URL(raw);
  if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) || u.username || u.password || u.search || u.hash || u.pathname !== '/')
    throw Error('需要站点 HTTPS 根地址（本机可用 HTTP）');
  return u.origin;
}
function version(s) {
  if (!/^\d+$/.test(s ?? '') || !Number.isSafeInteger(Number(s))) throw Error('需要明确的版本号');
  return Number(s);
}
function json(s) {return JSON.parse(s === '-' ? readFileSync(0, 'utf8') : s?.startsWith('@') ? readFileSync(s.slice(1), 'utf8') : s || '{}');}
function option(name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}
function flag(name) {const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true;}
function writeConfig(data) {
  mkdirSync(dirname(config), {recursive: true, mode: 0o700});
  const tmp = config + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(data), {mode: 0o600, flag: 'wx'});
  renameSync(tmp, config);
}

async function main() {
  if (!command || ['help', '--help', '-h'].includes(command)) {console.log(usage); return;}
  if (command === 'connect') {
    const [url, map] = args, origin = originOf(url);
    if (map !== undefined && !idPattern.test(map)) throw Error('无效地图 ID');
    const key = readFileSync(0, 'utf8').trim();
    if (!key || /[^\x21-\x7e]/.test(key)) throw Error('无效 API Key');
    writeConfig({origin, map, key});
    return;
  }
  if (process.platform !== 'win32' && (statSync(config).mode & 0o077)) throw Error('连接配置需要 chmod 600');
  const conf = JSON.parse(readFileSync(config, 'utf8'));
  const root = originOf(conf.origin);
  const map = mapFlag || process.env.PETIT_MAP || conf.map;
  async function call(path, body) {
    const options = {method: body ? 'POST' : 'GET', redirect: 'error', headers: {Authorization: 'Bearer ' + conf.key, 'Content-Type': 'application/json'}, body: body && JSON.stringify(body)};
    let r;
    try {r = await fetch(root + path, options);} catch {r = await fetch(root + path, options);}
    if ((r.headers.get('content-type') || '').startsWith('image/')) return Buffer.from(await r.arrayBuffer());
    const data = await r.json();
    if (!r.ok) throw Error(JSON.stringify(data));
    return data;
  }
  const mapApi = (path, body) => {
    if (!map || !idPattern.test(map)) throw Error('先用 petit use MAP 选择地图，或加 -m MAP');
    return call('/api/maps/' + map + '/' + path, body);
  };
  const write = base => ({base: version(base), request: process.env.PETIT_REQUEST_ID || randomUUID()});
  let out;
  const [a, b, c] = args;
  switch (command) {
    case 'use': if (!idPattern.test(a || '')) throw Error('需要地图 ID'); await call('/api/maps/' + a + '/meta'); writeConfig({...conf, map: a}); out = {map: a}; break;
    case 'maps': out = (await call('/api/maps' + (flag('--deleted') ? '?deleted=1' : ''))).map(m => ({id: m.id, title: m.title, revision: m.revision, updated: m.updated, by: m.actor, label: m.label, viewers: m.viewers, ...(m.deleted ? {deleted: m.deleted} : {}), current: m.id === map || undefined})); break;
    case 'templates': out = await call('/api/templates'); break;
    case 'create': {
      const template = option('--template'), file = option('--file'), image = option('--image'), link = option('--link'), from = option('--from'), id = option('--id'), flat = flag('--flat');
      const source = file ? {file: JSON.parse(readFileSync(file, 'utf8'))} : image ? {image: readFileSync(image).toString('base64')} : link ? {link}
        : from ? {from} : {template: template || 'hexia', start: flat ? 'flat' : 'original'};
      const body = {...(args[0] ? {title: args[0]} : {}), ...(id ? {id} : {}), ...source};
      out = await call('/api/maps', body);
      break;
    }
    case 'rename': out = await mapApi('meta', {title: a}); break;
    case 'delete': out = await mapApi('delete', {}); break;
    case 'undelete': out = await mapApi('undelete', {}); break;
    case 'status': out = await mapApi('meta'); break;
    case 'selection': {
      const {at} = await mapApi('presence');
      const r = await mapApi('run', {calls: [{name: 'get_browser_selection', input: {}}]});
      out = {...JSON.parse(r.results[0].content), reportedAt: at};
      break;
    }
    case 'history': out = await mapApi('history?offset=' + version(a || '0')); break;
    case 'tools': {const tools = await call('/api/tools'); out = a ? tools.find(t => t.name === a) : tools.map(t => ({name: t.name, access: t.access, description: t.description.split('. ')[0]})); if (!out) throw Error('未知工具'); break;}
    case 'catalog': out = await call('/api/catalog?q=' + encodeURIComponent(a || '')); break;
    case 'export': out = (await mapApi('file' + (a ? '?rev=' + version(a) : ''))).file; break;
    case 'read': out = await mapApi('run', {calls: [{name: a, input: json(b)}]}); break;
    case 'image': {
      if (!a) throw Error('需要 PNG 输出路径');
      const r = await mapApi('run', {calls: [{name: 'map_image', input: json(b)}]});
      writeFileSync(a, Buffer.from(r.results[0].image.dataUrl.split(',')[1], 'base64'), {mode: 0o600});
      return;
    }
    case 'thumb': if (!a) throw Error('需要 PNG 输出路径'); writeFileSync(a, await mapApi('thumb'), {mode: 0o600}); return;
    case 'preview': out = await mapApi('run', {calls: json(a), preview: true}); break;
    case 'apply': out = await mapApi('run', {...write(a), calls: json(b), ...(c ? {label: c} : {})}); break;
    case 'import': out = await mapApi('save', {...write(a), file: JSON.parse(readFileSync(b, 'utf8')), ...(c ? {label: c} : {})}); break;
    case 'restore': out = await mapApi('restore', {...write(a), rev: version(b)}); break;
    case 'watch': {
      const path = map ? '/api/maps/' + map + '/events' : '/api/events';
      const r = await fetch(root + path, {headers: {Authorization: 'Bearer ' + conf.key}});
      if (!r.ok) throw Error('HTTP ' + r.status);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of r.body) {
        buffer += decoder.decode(chunk, {stream: true});
        let i;
        while ((i = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, i); buffer = buffer.slice(i + 2);
          const data = block.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n');
          if (data) console.log(JSON.stringify({at: new Date().toISOString(), ...JSON.parse(data)}));
        }
      }
      return;
    }
    default: throw Error(usage);
  }
  console.log(JSON.stringify(out, null, 2));
}
main().catch(e => {console.error(e.message); process.exitCode = 1;});
