/** The cloud map's chrome in the editor: back to the gallery, the map's name and sync state, and a
 *  panel with rename, revision history and export. Drawn in the editor's own palette and faces. */
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { APP_FONT_FAMILY } from '../src/assets/fonts/family';
import { z } from '../src/ui/design/styles';
import { ACTIVE, DANGER_INK, INSET, LINE, MUTED, PLATE, PLATE_INK, SUCCESS, TEXT_PRIMARY, TRACK } from '../src/ui/design/tokens';
import { cloudStore, exportFile, flush, history, rename, restore, type Cloud, type HistoryEntry } from './browser';

const dot: Record<Cloud['phase'], string> = {
  loading: TRACK, synced: SUCCESS, dirty: '#FFB347', saving: '#FFB347', offline: '#B7AE9A', paused: '#B7AE9A', error: DANGER_INK, deleted: DANGER_INK,
};
function statusText(c: Cloud): string {
  switch (c.phase) {
    case 'loading': return '打开中';
    case 'synced': return 'v' + c.rev;
    case 'dirty': return '待保存';
    case 'saving': return '保存中';
    case 'offline': return '离线';
    case 'paused': return '同步暂停';
    case 'deleted': return '已删除';
    default: return '同步出错';
  }
}
const who = (actor: string) => (actor === 'api' ? '本地助手' : '网页');
const relative = new Intl.RelativeTimeFormat('zh', { numeric: 'auto' });
function ago(stamp: string): string {
  const s = (new Date(stamp).getTime() - Date.now()) / 1000;
  for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60]] as const)
    if (Math.abs(s) >= size) return relative.format(Math.round(s / size), unit);
  return '刚刚';
}

const plate: CSSProperties = { background: PLATE, color: PLATE_INK, boxShadow: `0 0 0 1px ${LINE}` };
const pill = (on = false): CSSProperties => ({
  border: 0, borderRadius: 999, padding: '7px 14px', font: 'inherit', fontWeight: 700, fontSize: 13, cursor: 'pointer',
  background: on ? ACTIVE : INSET, color: PLATE_INK, whiteSpace: 'nowrap',
});

function Bar() {
  const c = useSyncExternalStore(cloudStore.subscribe, cloudStore.get);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    addEventListener('pointerdown', away, true); addEventListener('keydown', esc);
    return () => { removeEventListener('pointerdown', away, true); removeEventListener('keydown', esc); };
  }, [open]);
  const back = async () => { await flush(); location.href = '/'; };
  return (
    <div ref={root} style={{ position: 'fixed', top: 14, left: '50%', transform: 'translateX(-50%)', zIndex: open ? z.opened : z.panel, fontFamily: APP_FONT_FAMILY, display: 'grid', justifyItems: 'center', gap: 8, pointerEvents: 'none' }}>
      <div style={{ display: 'flex', gap: 6, pointerEvents: 'auto' }}>
        <button type="button" title="返回地图库" aria-label="返回地图库" onClick={() => void back()}
          style={{ ...plate, border: 0, width: 38, height: 38, borderRadius: 999, cursor: 'pointer', display: 'grid', placeItems: 'center', padding: 0 }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={PLATE_INK} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M15 5l-7 7 7 7" /></svg>
        </button>
        <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)} title={c.note || c.title}
          style={{ ...plate, border: 0, height: 38, borderRadius: 999, padding: '0 14px 0 12px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8, font: 'inherit', maxWidth: 'min(46vw, 360px)' }}>
          <span style={{ width: 9, height: 9, borderRadius: 9, background: dot[c.phase], flex: 'none', boxShadow: c.phase === 'synced' ? `0 0 0 3px ${SUCCESS}33` : 'none', transition: 'background .2s' }} />
          <span style={{ fontWeight: 700, fontSize: 14, color: TEXT_PRIMARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title || c.id}</span>
          <span style={{ fontSize: 12, fontWeight: 700, color: MUTED, whiteSpace: 'nowrap' }}>{statusText(c)}</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke={MUTED} strokeWidth="3" strokeLinecap="round" style={{ flex: 'none', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }}><path d="M6 9l6 6 6-6" /></svg>
        </button>
      </div>
      {c.note && !open && (
        <div style={{ ...plate, pointerEvents: 'auto', borderRadius: 12, padding: '5px 12px', fontSize: 12, fontWeight: 700, color: c.phase === 'error' || c.phase === 'deleted' ? DANGER_INK : PLATE_INK }}>{c.note}</div>
      )}
      {open && <Panel cloud={c} close={() => setOpen(false)} back={back} />}
    </div>
  );
}

function Panel({ cloud, close, back }: { cloud: Cloud; close: () => void; back: () => Promise<void> }) {
  const [title, setTitle] = useState(cloud.title);
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(0);
  useEffect(() => { history().then(setEntries, e => setError(String(e.message))); }, [cloud.rev]);
  const commitTitle = async () => {
    const t = title.trim();
    if (!t || t === cloud.title) { setTitle(cloud.title); return; }
    try { await rename(t); } catch (e) { setError((e as Error).message); setTitle(cloud.title); }
  };
  const back2 = async (rev: number) => {
    setWorking(rev);
    try { await restore(rev); close(); } catch (e) { setError((e as Error).message); } finally { setWorking(0); }
  };
  return (
    <div style={{ ...plate, pointerEvents: 'auto', width: 'min(380px, calc(100vw - 24px))', borderRadius: 22, padding: 16, display: 'grid', gap: 12, textAlign: 'left' }}>
      <input value={title} maxLength={60} aria-label="地图名称" onChange={e => setTitle(e.target.value)} onBlur={() => void commitTitle()}
        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); e.stopPropagation(); }}
        style={{ border: 0, borderRadius: 12, padding: '9px 12px', background: INSET, font: 'inherit', fontWeight: 700, fontSize: 16, color: TEXT_PRIMARY, outline: 'none' }} />
      <Line label="同步">{cloud.note || ({ synced: '已与云端一致', saving: '正在保存', dirty: '停笔后自动保存', offline: '离线，恢复后自动补传', paused: '同步暂停', loading: '打开中', error: '同步出错', deleted: '已删除' } as const)[cloud.phase]}</Line>
      <Line label="观看">{cloud.viewers > 1 ? `${cloud.viewers} 个编辑器窗口打开着这张图` : '只有这个窗口'}</Line>
      {error && <div style={{ color: DANGER_INK, fontSize: 13, fontWeight: 700 }}>{error}</div>}
      <div style={{ fontSize: 12, fontWeight: 700, color: MUTED, marginTop: 4 }}>历史版本</div>
      <div style={{ maxHeight: 'min(46vh, 360px)', overflowY: 'auto', display: 'grid', gap: 2, margin: '0 -6px' }}>
        {!entries && <div style={{ fontSize: 13, color: MUTED, padding: 6 }}>加载中…</div>}
        {entries?.map(h => (
          <div key={h.rev} style={{ display: 'grid', gridTemplateColumns: 'auto 1fr auto', alignItems: 'center', gap: 10, padding: '7px 6px', borderRadius: 12, background: h.rev === cloud.rev ? INSET : 'transparent' }}>
            <span style={{ fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: h.actor === 'api' ? '#DCEBC4' : TRACK }}>v{h.rev}</span>
            <span style={{ minWidth: 0 }}>
              <span style={{ display: 'block', fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={h.label}>{h.label}</span>
              <span style={{ display: 'block', fontSize: 12, color: MUTED }}>{who(h.actor)} · {ago(h.stamp)}</span>
            </span>
            {h.rev === cloud.rev
              ? <span style={{ fontSize: 12, fontWeight: 700, color: MUTED, padding: '0 8px' }}>当前</span>
              : <button type="button" style={{ ...pill(), padding: '5px 12px', fontSize: 12 }} disabled={!!working} onClick={() => void back2(h.rev)}>{working === h.rev ? '恢复中' : '恢复'}</button>}
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={pill()} onClick={exportFile}>导出 JSON</button>
        <button type="button" style={{ ...pill(), background: PLATE_INK, color: '#fff' }} onClick={() => void back()}>返回地图库</button>
      </div>
    </div>
  );
}
function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 10, fontSize: 13 }}>
      <span style={{ color: MUTED, fontWeight: 700, flex: 'none' }}>{label}</span>
      <span style={{ fontWeight: 500 }}>{children}</span>
    </div>
  );
}

export function mount() {
  const host = document.createElement('div');
  host.id = 'petit-cloud';
  document.body.append(host);
  createRoot(host).render(<Bar />);
}
