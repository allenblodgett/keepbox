'use client';

import { ContextMenu, Dialog as RDialog, DropdownMenu } from 'radix-ui';
import { X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

/* ---- menus -----------------------------------------------------------------
 * One item list renders as either a right-click menu or a "⋯" dropdown, so
 * both always offer the same actions.
 */

export type MenuEntry =
  | {
      label: string;
      icon?: ReactNode;
      onSelect: () => void;
      danger?: boolean;
      disabled?: boolean;
      shortcut?: string;
    }
  | 'separator';

function items(kind: 'context' | 'dropdown', entries: MenuEntry[]) {
  const M = kind === 'context' ? ContextMenu : DropdownMenu;
  return entries.map((e, i) =>
    e === 'separator' ? (
      <M.Separator key={`sep-${i}`} className="menu-separator" />
    ) : (
      <M.Item
        key={e.label}
        className={`menu-item${e.danger ? ' danger' : ''}`}
        onSelect={e.onSelect}
        disabled={e.disabled ?? false}
      >
        {e.icon}
        {e.label}
        {e.shortcut && <span className="shortcut">{e.shortcut}</span>}
      </M.Item>
    ),
  );
}

export function ContextMenuArea({
  entries,
  children,
  onOpen,
}: {
  entries: MenuEntry[];
  children: ReactNode;
  onOpen?: () => void;
}) {
  return (
    <ContextMenu.Root onOpenChange={(open) => open && onOpen?.()}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="menu">{items('context', entries)}</ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

export function DropdownMenuButton({
  entries,
  trigger,
  align = 'end',
}: {
  entries: MenuEntry[];
  trigger: ReactNode;
  align?: 'start' | 'end';
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu" align={align} sideOffset={6}>
          {items('dropdown', entries)}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/* ---- dialogs ----------------------------------------------------------------- */

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  wide,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="dialog-overlay" />
        <RDialog.Content
          className={`dialog${wide ? ' wide' : ''}`}
          {...(!description && { 'aria-describedby': undefined })}
        >
          <div style={{ display: 'flex', alignItems: 'start', gap: 8 }}>
            <RDialog.Title style={{ flex: 1 }}>{title}</RDialog.Title>
            <RDialog.Close className="icon-btn" aria-label="Close">
              <X size={18} />
            </RDialog.Close>
          </div>
          {description && (
            <RDialog.Description className="dialog-desc">{description}</RDialog.Description>
          )}
          {children}
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

/* ---- toasts ------------------------------------------------------------------- */

interface Toast {
  id: number;
  message: string;
  tone: 'info' | 'error';
  action?: { label: string; run: () => void };
}

interface ToastApi {
  show: (message: string, options?: { tone?: Toast['tone']; action?: Toast['action'] }) => void;
}

const ToastContext = createContext<ToastApi>({ show: () => {} });

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);

  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  const show = useCallback<ToastApi['show']>(
    (message, options = {}) => {
      const id = ++seq.current;
      setToasts((t) => [
        ...t.slice(-2),
        {
          id,
          message,
          tone: options.tone ?? 'info',
          ...(options.action && { action: options.action }),
        },
      ]);
      setTimeout(() => dismiss(id), options.action ? 8000 : 4500);
    },
    [dismiss],
  );

  const api = useMemo(() => ({ show }), [show]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.tone === 'error' ? ' error' : ''}`}>
            <span className="grow">{t.message}</span>
            {t.action && (
              <button
                type="button"
                onClick={() => {
                  t.action!.run();
                  dismiss(t.id);
                }}
              >
                {t.action.label}
              </button>
            )}
            <button type="button" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
              <X size={16} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);
