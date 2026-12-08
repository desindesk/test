import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from './Button.js';

export interface DialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}

export function Dialog({ open, title, onClose, children, footer }: DialogProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 'var(--cwos-space-4)',
        zIndex: 50,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '480px',
          background: 'var(--cwos-bg-elevated)',
          border: '1px solid var(--cwos-border-subtle)',
          borderRadius: 'var(--cwos-radius-lg)',
          boxShadow: 'var(--cwos-shadow-lg)',
          padding: 'var(--cwos-space-5)',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--cwos-space-4)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0, fontSize: 'var(--cwos-text-lg)', fontWeight: 600 }}>{title}</h2>
          <Button size="sm" variant="quiet" aria-label="Close dialog" onClick={onClose}>
            ✕
          </Button>
        </div>
        <div>{children}</div>
        {footer ? <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>{footer}</div> : null}
      </div>
    </div>
  );
}

export interface MenuItem {
  readonly id: string;
  readonly label: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export interface MenuProps {
  readonly triggerLabel: string;
  readonly items: readonly MenuItem[];
  readonly align?: 'left' | 'right';
}

export function Menu({ triggerLabel, items, align = 'right' }: MenuProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={containerRef} style={{ position: 'relative', display: 'inline-block' }}>
      <Button
        size="sm"
        variant="quiet"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        onClick={() => setOpen((v) => !v)}
      >
        {triggerLabel}
      </Button>
      {open ? (
        <div
          role="menu"
          style={{
            position: 'absolute',
            top: '100%',
            [align === 'right' ? 'right' : 'left']: 0,
            marginTop: '4px',
            minWidth: '180px',
            background: 'var(--cwos-bg-elevated)',
            border: '1px solid var(--cwos-border-subtle)',
            borderRadius: 'var(--cwos-radius-md)',
            boxShadow: 'var(--cwos-shadow-md)',
            padding: '4px',
            zIndex: 40,
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          {items.map((item) => (
            <button
              key={item.id}
              role="menuitem"
              type="button"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              style={{
                textAlign: 'left',
                padding: '7px 10px',
                border: 'none',
                borderRadius: 'var(--cwos-radius-sm)',
                background: 'transparent',
                color: item.danger ? 'var(--cwos-status-danger-fg)' : 'var(--cwos-fg-primary)',
                fontSize: 'var(--cwos-text-sm)',
                cursor: item.disabled ? 'not-allowed' : 'pointer',
                fontFamily: 'inherit',
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export interface PopoverProps {
  readonly open: boolean;
  readonly label: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

export function Popover({ open, label, onClose, children }: PopoverProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="region"
      aria-label={label}
      style={{
        position: 'absolute',
        right: 0,
        top: '100%',
        marginTop: '6px',
        minWidth: '280px',
        maxWidth: '360px',
        background: 'var(--cwos-bg-elevated)',
        border: '1px solid var(--cwos-border-subtle)',
        borderRadius: 'var(--cwos-radius-lg)',
        boxShadow: 'var(--cwos-shadow-md)',
        padding: 'var(--cwos-space-3)',
        zIndex: 45,
      }}
    >
      {children}
    </div>
  );
}
