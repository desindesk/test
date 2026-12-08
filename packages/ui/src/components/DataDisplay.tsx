import { useState, type ReactNode } from 'react';
import { Button } from './Button.js';

export interface TabsProps {
  readonly label: string;
  readonly tabs: readonly { readonly id: string; readonly label: string }[];
  readonly activeTabId: string;
  readonly onTabChange: (tabId: string) => void;
}

export function Tabs({ label, tabs, activeTabId, onTabChange }: TabsProps) {
  return (
    <div
      role="tablist"
      aria-label={label}
      style={{
        display: 'flex',
        gap: 'var(--cwos-space-4)',
        borderBottom: '1px solid var(--cwos-border-subtle)',
      }}
    >
      {tabs.map((tab) => {
        const selected = tab.id === activeTabId;
        return (
          <button
            key={tab.id}
            role="tab"
            type="button"
            aria-selected={selected}
            onClick={() => onTabChange(tab.id)}
            style={{
              padding: '8px 2px',
              background: 'transparent',
              border: 'none',
              borderBottom: selected ? '2px solid var(--cwos-accent)' : '2px solid transparent',
              color: selected ? 'var(--cwos-fg-primary)' : 'var(--cwos-fg-secondary)',
              fontWeight: selected ? 600 : 500,
              fontSize: 'var(--cwos-text-sm)',
              cursor: 'pointer',
              fontFamily: 'inherit',
            }}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

export interface HierarchyTreeNode {
  readonly id: string;
  readonly label: string;
  readonly kind: 'section' | 'subsection' | 'project';
  readonly children?: readonly HierarchyTreeNode[];
}

export interface HierarchyTreeProps {
  readonly nodes: readonly HierarchyTreeNode[];
  readonly selectedId?: string | null;
  readonly onSelectNode?: (node: HierarchyTreeNode) => void;
}

/**
 * Names-only expandable Section -> Subsection -> Project hierarchy tree (UX Spec §20.1).
 * Uses chevrons for expandable nodes and deliberately omits folder/file icons or metadata columns.
 */
export function HierarchyTree({ nodes, selectedId, onSelectNode }: HierarchyTreeProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const renderNodes = (items: readonly HierarchyTreeNode[], depth: number): ReactNode =>
    items.map((node) => {
      const hasChildren = Boolean(node.children && node.children.length > 0);
      const isExpanded = expanded[node.id] ?? true;
      const isSelected = selectedId === node.id;

      return (
        <div key={node.id} role="treeitem" aria-expanded={hasChildren ? isExpanded : undefined}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              padding: '4px 6px',
              paddingLeft: `${depth * 12 + 6}px`,
              borderRadius: 'var(--cwos-radius-sm)',
              background: isSelected ? 'var(--cwos-accent-soft)' : 'transparent',
            }}
          >
            {hasChildren ? (
              <button
                type="button"
                aria-label={isExpanded ? `Collapse ${node.label}` : `Expand ${node.label}`}
                onClick={() => setExpanded((prev) => ({ ...prev, [node.id]: !isExpanded }))}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--cwos-fg-muted)',
                  cursor: 'pointer',
                  padding: '0 2px',
                  fontSize: '11px',
                }}
              >
                {isExpanded ? '▾' : '▸'}
              </button>
            ) : (
              <span style={{ width: '14px', display: 'inline-block' }} />
            )}
            <button
              type="button"
              onClick={() => onSelectNode?.(node)}
              style={{
                border: 'none',
                background: 'transparent',
                color: isSelected ? 'var(--cwos-accent)' : 'var(--cwos-fg-primary)',
                fontWeight: node.kind === 'project' ? 400 : 600,
                fontSize: 'var(--cwos-text-sm)',
                textAlign: 'left',
                cursor: 'pointer',
                flex: 1,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontFamily: 'inherit',
              }}
            >
              {node.label}
            </button>
          </div>
          {hasChildren && isExpanded ? renderNodes(node.children!, depth + 1) : null}
        </div>
      );
    });

  return (
    <div role="tree" aria-label="My Projects hierarchy" style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
      {renderNodes(nodes, 0)}
    </div>
  );
}

export interface TableColumn<T> {
  readonly key: string;
  readonly header: string;
  readonly render: (row: T) => ReactNode;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  emptyState,
}: {
  readonly columns: readonly TableColumn<T>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T) => string;
  readonly emptyState?: ReactNode;
}) {
  if (rows.length === 0 && emptyState) {
    return <>{emptyState}</>;
  }
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--cwos-text-sm)' }}>
        <thead>
          <tr style={{ borderBottom: '1px solid var(--cwos-border-subtle)', textAlign: 'left' }}>
            {columns.map((col) => (
              <th
                key={col.key}
                style={{
                  padding: '8px 10px',
                  fontWeight: 500,
                  color: 'var(--cwos-fg-secondary)',
                  fontSize: 'var(--cwos-text-xs)',
                }}
              >
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)} style={{ borderBottom: '1px solid var(--cwos-border-subtle)' }}>
              {columns.map((col) => (
                <td key={col.key} style={{ padding: '8px 10px' }}>
                  {col.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Panel({
  title,
  onClose,
  children,
}: {
  readonly title: string;
  readonly onClose?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <aside
      aria-label={title}
      style={{
        border: '1px solid var(--cwos-border-subtle)',
        borderRadius: 'var(--cwos-radius-lg)',
        background: 'var(--cwos-bg-elevated)',
        padding: 'var(--cwos-space-4)',
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--cwos-space-3)',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3 style={{ margin: 0, fontSize: 'var(--cwos-text-md)', fontWeight: 600 }}>{title}</h3>
        {onClose ? (
          <Button size="sm" variant="quiet" aria-label={`Close ${title}`} onClick={onClose}>
            ✕
          </Button>
        ) : null}
      </div>
      {children}
    </aside>
  );
}

export function ContextualState({
  tone = 'neutral',
  title,
  description,
  action,
}: {
  readonly tone?: 'neutral' | 'info' | 'warning' | 'danger';
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
}) {
  const toneColors = {
    neutral: { bg: 'var(--cwos-bg-subtle)', fg: 'var(--cwos-fg-primary)' },
    info: { bg: 'var(--cwos-status-info-bg)', fg: 'var(--cwos-status-info-fg)' },
    warning: { bg: 'var(--cwos-status-warn-bg)', fg: 'var(--cwos-status-warn-fg)' },
    danger: { bg: 'var(--cwos-status-danger-bg)', fg: 'var(--cwos-status-danger-fg)' },
  }[tone];

  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      style={{
        padding: 'var(--cwos-space-4)',
        borderRadius: 'var(--cwos-radius-md)',
        border: '1px solid var(--cwos-border-subtle)',
        background: toneColors.bg,
        color: toneColors.fg,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 'var(--cwos-space-3)',
        flexWrap: 'wrap',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
        <strong style={{ fontSize: 'var(--cwos-text-sm)' }}>{title}</strong>
        {description ? <span style={{ fontSize: 'var(--cwos-text-xs)' }}>{description}</span> : null}
      </div>
      {action}
    </div>
  );
}

export function UndoToast({
  message,
  onUndo,
  onDismiss,
}: {
  readonly message: string;
  readonly onUndo?: () => void;
  readonly onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed',
        bottom: '20px',
        left: '50%',
        transform: 'translateX(-50%)',
        background: 'var(--cwos-fg-primary)',
        color: 'var(--cwos-fg-inverse)',
        padding: '8px 14px',
        borderRadius: 'var(--cwos-radius-md)',
        boxShadow: 'var(--cwos-shadow-md)',
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        zIndex: 60,
        fontSize: 'var(--cwos-text-sm)',
      }}
    >
      <span>{message}</span>
      {onUndo ? (
        <button
          type="button"
          onClick={onUndo}
          style={{
            background: 'transparent',
            border: 'none',
            color: '#93c5fd',
            fontWeight: 600,
            cursor: 'pointer',
            fontFamily: 'inherit',
          }}
        >
          Undo
        </button>
      ) : null}
      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={onDismiss}
        style={{
          background: 'transparent',
          border: 'none',
          color: 'inherit',
          cursor: 'pointer',
        }}
      >
        ✕
      </button>
    </div>
  );
}
