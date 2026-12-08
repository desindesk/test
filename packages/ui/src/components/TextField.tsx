import { useId, type InputHTMLAttributes } from 'react';

export interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly label: string;
  readonly hint?: string;
  readonly error?: string | null;
}

export function TextField({ label, hint, error, id, style, ...rest }: TextFieldProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const describedBy = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <label
        htmlFor={inputId}
        style={{
          fontSize: 'var(--cwos-text-sm)',
          fontWeight: 500,
          color: 'var(--cwos-fg-primary)',
        }}
      >
        {label}
      </label>
      <input
        id={inputId}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        style={{
          padding: '8px 10px',
          fontSize: 'var(--cwos-text-sm)',
          fontFamily: 'inherit',
          color: 'var(--cwos-fg-primary)',
          background: 'var(--cwos-bg-canvas)',
          border: `1px solid ${error ? 'var(--cwos-status-danger-fg)' : 'var(--cwos-border-strong)'}`,
          borderRadius: 'var(--cwos-radius-md)',
          ...style,
        }}
        {...rest}
      />
      {hint && !error ? (
        <span
          id={`${inputId}-hint`}
          style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}
        >
          {hint}
        </span>
      ) : null}
      {error ? (
        <span
          id={`${inputId}-error`}
          role="alert"
          style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-status-danger-fg)' }}
        >
          {error}
        </span>
      ) : null}
    </div>
  );
}
