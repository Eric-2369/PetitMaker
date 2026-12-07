import { parentPort, workerData } from 'node:worker_threads';
import { design, readMap, saveMap, blank, thumbnail, fromShare } from '../dist-engine/engine.js';
try {
  const d = workerData;
  const value = d.op === 'design' ? await design(d.file, d.calls, d.writable, d.presence)
    : d.op === 'normalize' ? saveMap(readMap(d.file))
      : d.op === 'blank' ? blank(d.template, d.start)
        : d.op === 'thumb' ? thumbnail(d.file)
          : d.op === 'share' ? await fromShare({png: d.png, link: d.link})
          : (() => {throw Error('unknown op');})();
  parentPort.postMessage({value});
} catch (e) {parentPort.postMessage({error: e instanceof Error ? e.message : String(e)});}
