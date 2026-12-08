import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly children: ReactNode;
}

const VARIANT_STYLES: Record<ButtonVariant, CSSProperties> = {
  primary: {
    background: 'var(--cwos-accent)',
    color: '#ffffff',
    border: '1px solid var(--cwos-accent)',
  },
  secondary: {
    background: 'var(--cwos-bg-elevated)',
    color: 'var(--cwos-fg-primary)',
    border: '1px solid var(--cwos-border-strong)',
  },
  quiet: {
    background: 'transparent',
    color: 'var(--cwos-fg-secondary)',
    border: '1px solid transparent',
  },
  danger: {
    background: 'var(--cwos-status-danger-bg)',
    color: 'var(--cwos-status-danger-fg)',
    border: '1px solid currentColor',
  },
};

export function Button({
  variant = 'secondary',
  size = 'md',
  style,
  type = 'button',
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '6px',
        padding: size === 'sm' ? '5px 10px' : '8px 14px',
        fontSize: size === 'sm' ? 'var(--cwos-text-xs)' : 'var(--cwos-text-sm)',
        fontWeight: 500,
        borderRadius: 'var(--cwos-radius-md)',
        cursor: rest.disabled ? 'not-allowed' : 'pointer',
        opacity: rest.disabled ? 0.55 : 1,
        fontFamily: 'inherit',
        ...VARIANT_STYLES[variant],
        ...style,
      }}
      {...rest}
    >
      {children}
    </button>
  );
}
