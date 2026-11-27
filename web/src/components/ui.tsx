import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

// ---- toasts ---------------------------------------------------------------
interface Toast { id: number; msg: string; kind: 'ok' | 'err' }
interface ToastCtx { push: (msg: string, kind?: 'ok' | 'err') => void }
const ToastContext = createContext<ToastCtx>({ push: () => {} });
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((msg: string, kind: 'ok' | 'err' = 'ok') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }, []);
  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <div className="toast">
        {toasts.map((t) => (
          <div key={t.id} className={`t ${t.kind}`}>{t.msg}</div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** Run an async action, toasting success/failure. */
export function useAction() {
  const { push } = useToast();
  return useCallback(
    async (fn: () => Promise<unknown>, okMsg?: string) => {
      try {
        await fn();
        if (okMsg) push(okMsg, 'ok');
        return true;
      } catch (e) {
        push((e as Error).message, 'err');
        return false;
      }
    },
    [push],
  );
}

// ---- confirm modal --------------------------------------------------------
export interface ConfirmOpts {
  title: string;
  body: ReactNode;
  warn?: string;
  confirmWord?: string; // require typing this word
  confirmLabel?: string;
  danger?: boolean;
}

export function Confirm({ opts, onCancel, onConfirm }: { opts: ConfirmOpts; onCancel: () => void; onConfirm: () => void }) {
  const [typed, setTyped] = useState('');
  const ready = !opts.confirmWord || typed === opts.confirmWord;
  // Escape always cancels. Enter confirms only once the typed word matches; for
  // dialogs with no word to type, Enter is ignored so a stray keypress can't confirm.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
      else if (e.key === 'Enter' && opts.confirmWord && ready) onConfirm();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel, onConfirm, opts.confirmWord, ready]);
  return (
    <div className="modal-bg" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>{opts.title}</h3>
        <p>{opts.body}</p>
        {opts.warn && <div className="warnbox">⚠ {opts.warn}</div>}
        {opts.confirmWord && (
          <div style={{ margin: '12px 0' }}>
            <div className="muted" style={{ marginBottom: 6 }}>
              Type <span className="mono">{opts.confirmWord}</span> to confirm:
            </div>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={opts.confirmWord} style={{ width: '100%' }} autoFocus />
          </div>
        )}
        <div className="row between" style={{ marginTop: 16 }}>
          <button className="ghost" onClick={onCancel}>Cancel</button>
          <button className={opts.danger ? 'danger' : 'primary'} disabled={!ready} onClick={onConfirm}>
            {opts.confirmLabel ?? 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
}
