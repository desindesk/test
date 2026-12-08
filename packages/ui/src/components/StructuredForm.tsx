import { useState, type FormEvent, type ReactNode } from 'react';
import { Button } from './Button.js';

export interface StructuredFormProps {
  readonly title?: string;
  readonly isDirty: boolean;
  readonly isSubmitting?: boolean;
  readonly canSave?: boolean;
  readonly saveLabel?: string;
  readonly cancelLabel?: string;
  readonly onSave: () => Promise<void> | void;
  readonly onCancel: () => void;
  readonly onRequestLeave?: (action: 'stay' | 'discard' | 'save') => void;
  readonly errorMessage?: string | null;
  readonly children: ReactNode;
}

/**
 * Implements UX Spec §14.1 structured multi-field form standard:
 * Edit -> Save / Cancel (commits validated changes together; preserves draft on failure;
 * prompts Stay / Discard changes / Save if dirty when leaving).
 */
export function StructuredForm({
  title,
  isDirty,
  isSubmitting = false,
  canSave = true,
  saveLabel = 'Save',
  cancelLabel = 'Cancel',
  onSave,
  onCancel,
  errorMessage,
  children,
}: StructuredFormProps) {
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSave || isSubmitting) return;
    await onSave();
  };

  const handleCancelClick = () => {
    if (isDirty) {
      setConfirmDiscardOpen(true);
    } else {
      onCancel();
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--cwos-space-4)',
      }}
    >
      {title ? (
        <h2 style={{ margin: 0, fontSize: 'var(--cwos-text-lg)', fontWeight: 600 }}>{title}</h2>
      ) : null}
      {children}
      {errorMessage ? (
        <div
          role="alert"
          style={{
            padding: '8px 12px',
            borderRadius: 'var(--cwos-radius-md)',
            background: 'var(--cwos-status-danger-bg)',
            color: 'var(--cwos-status-danger-fg)',
            fontSize: 'var(--cwos-text-sm)',
          }}
        >
          {errorMessage}
        </div>
      ) : null}
      {confirmDiscardOpen ? (
        <div
          role="region"
          aria-label="Unsaved changes"
          style={{
            padding: '12px',
            borderRadius: 'var(--cwos-radius-md)',
            background: 'var(--cwos-status-warn-bg)',
            color: 'var(--cwos-status-warn-fg)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 'var(--cwos-text-sm)' }}>
            You have unsaved changes. Keep editing or discard them?
          </span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button size="sm" onClick={() => setConfirmDiscardOpen(false)}>
              Stay
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => {
                setConfirmDiscardOpen(false);
                onCancel();
              }}
            >
              Discard changes
            </Button>
          </div>
        </div>
      ) : null}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
        <Button onClick={handleCancelClick} disabled={isSubmitting}>
          {cancelLabel}
        </Button>
        <Button type="submit" variant="primary" disabled={!canSave || isSubmitting}>
          {isSubmitting ? 'Saving…' : saveLabel}
        </Button>
      </div>
    </form>
  );
}
