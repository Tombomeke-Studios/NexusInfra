import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';

// Minimal toast system: a provider holds the active toasts, useToast() pushes
// them, and the viewport renders them in an aria-live region with auto-dismiss.
// The default context is a no-op so components work without a provider (tests).

type ToastVariant = 'success' | 'error' | 'info';
interface Toast {
  id: number;
  heading: string;
  message: string;
  variant: ToastVariant;
  action?: ToastAction;
  leaving?: boolean;
}

/** One button on a toast, such as Undo; the toast stays a little longer to give time to press it. */
export interface ToastAction {
  label: string;
  run: () => void;
}

interface ToastApi {
  toast: (message: string, variant?: ToastVariant, title?: string, action?: ToastAction) => void;
}

const DEFAULT_HEADING: Record<ToastVariant, string> = { success: 'Success', error: 'Stopped', info: 'Working' };

const ToastContext = createContext<ToastApi>({ toast: () => {} });

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

const AUTO_DISMISS_MS = 4000;
const ACTION_DISMISS_MS = 8000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  // Mark the toast as leaving so its exit animation plays, then drop it.
  const remove = useCallback((id: number) => {
    setToasts((ts) => ts.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
    setTimeout(() => setToasts((ts) => ts.filter((t) => t.id !== id)), 200);
  }, []);

  const toast = useCallback(
    (message: string, variant: ToastVariant = 'info', title?: string, action?: ToastAction) => {
      const id = Date.now() + Math.random();
      setToasts((ts) => [...ts, { id, message, variant, action, heading: title || DEFAULT_HEADING[variant] }]);
      setTimeout(() => remove(id), action ? ACTION_DISMISS_MS : AUTO_DISMISS_MS);
    },
    [remove]
  );

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <div className="toast-viewport" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`toast toast--${t.variant}${t.leaving ? ' toast--leaving' : ''}`}
            onClick={() => remove(t.id)}
          >
            <span className="toast__icon">{t.variant === 'success' ? '✓' : t.variant === 'error' ? '!' : 'i'}</span>
            <span className="toast__msg">
              <span className="toast__heading">{t.heading}</span>
              <span className="toast__text">{t.message}</span>
            </span>
            {t.action && (
              <button
                className="btn btn--secondary btn--sm toast__action"
                onClick={(e) => {
                  e.stopPropagation();
                  t.action?.run();
                  remove(t.id);
                }}
              >
                {t.action.label}
              </button>
            )}
            <span className="toast__bar" style={t.action ? { animationDuration: `${ACTION_DISMISS_MS}ms` } : undefined} />
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
