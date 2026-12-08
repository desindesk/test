import { useState, type FormEvent, type ReactNode } from 'react';
import { MY_WORK_SIDEBAR_ITEMS } from '../tokens.js';
import { HierarchyTree as TreeWidget, type HierarchyTreeNode } from '../components/DataDisplay.js';
import { Button } from '../components/Button.js';
import { GlobalShellBar, type GlobalShellBarProps } from './GlobalShellBar.js';

export type MyWorkSectionId = (typeof MY_WORK_SIDEBAR_ITEMS)[number]['id'];

export interface WorkspaceShellProps extends Omit<GlobalShellBarProps, 'showPrimaryNav'> {
  readonly activeSidebarItem: MyWorkSectionId | null;
  readonly onSelectSidebarItem: (item: MyWorkSectionId) => void;
  readonly myProjectsTree?: readonly HierarchyTreeNode[];
  readonly selectedProjectId?: string | null;
  readonly onSelectTreeNode?: (node: HierarchyTreeNode) => void;
  readonly hideBottomSearchComposer?: boolean;
  readonly bottomSearchPlaceholder?: string;
  readonly onSubmitContextSearch?: (query: string) => void;
  readonly children: ReactNode;
}

const SIDEBAR_ICONS: Record<MyWorkSectionId, string> = {
  'my-projects': '◰',
  boards: '⊞',
  tasks: '☑',
  schedule: '◷',
  meetings: '◫',
  pinned: '◈',
};

/**
 * Non-Home Workspace Shell (UX §18):
 * - Persistent top nav: Home · My Work · Projects · Library
 * - Collapsible fixed-width My Work sidebar: My Projects · Boards · Tasks · Schedule · Meetings · Pinned
 * - Bottom-anchored Ask / Search composer (hidden when Project Dashboard owns the top composer).
 */
export function WorkspaceShell({
  activeSidebarItem,
  onSelectSidebarItem,
  myProjectsTree = [],
  selectedProjectId,
  onSelectTreeNode,
  hideBottomSearchComposer = false,
  bottomSearchPlaceholder = 'Ask or search in this workspace…',
  onSubmitContextSearch,
  children,
  ...shellProps
}: WorkspaceShellProps) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [myProjectsExpanded, setMyProjectsExpanded] = useState(true);
  const [query, setQuery] = useState('');

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    onSubmitContextSearch?.(trimmed);
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--cwos-bg-canvas)' }}>
      <GlobalShellBar
        {...shellProps}
        showPrimaryNav={true}
        sidebarCollapsed={!sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
      />

      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        {sidebarOpen ? (
          <aside
            aria-label="My Work navigation"
            style={{
              width: 'var(--cwos-sidebar-width)',
              flexShrink: 0,
              borderRight: '1px solid var(--cwos-border-subtle)',
              background: 'var(--cwos-bg-subtle)',
              padding: 'var(--cwos-space-3)',
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
              overflowY: 'auto',
            }}
          >
            {MY_WORK_SIDEBAR_ITEMS.map((item) => {
              const selected = activeSidebarItem === item.id;
              return (
                <div key={item.id}>
                  <div style={{ display: 'flex', alignItems: 'center' }}>
                    <button
                      type="button"
                      aria-current={selected ? 'page' : undefined}
                      onClick={() => onSelectSidebarItem(item.id)}
                      style={{
                        flex: 1,
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '7px 10px',
                        borderRadius: 'var(--cwos-radius-md)',
                        border: 'none',
                        background: selected ? 'var(--cwos-accent-soft)' : 'transparent',
                        color: selected ? 'var(--cwos-accent)' : 'var(--cwos-fg-primary)',
                        fontWeight: selected ? 600 : 500,
                        fontSize: 'var(--cwos-text-sm)',
                        textAlign: 'left',
                        cursor: 'pointer',
                        fontFamily: 'inherit',
                      }}
                    >
                      <span aria-hidden="true">{SIDEBAR_ICONS[item.id]}</span>
                      <span>{item.label}</span>
                    </button>
                    {item.id === 'my-projects' && myProjectsTree.length > 0 ? (
                      <button
                        type="button"
                        aria-label={myProjectsExpanded ? 'Collapse My Projects' : 'Expand My Projects'}
                        onClick={() => setMyProjectsExpanded((v) => !v)}
                        style={{
                          border: 'none',
                          background: 'transparent',
                          color: 'var(--cwos-fg-muted)',
                          cursor: 'pointer',
                          padding: '4px 6px',
                        }}
                      >
                        {myProjectsExpanded ? '▾' : '▸'}
                      </button>
                    ) : null}
                  </div>
                  {item.id === 'my-projects' && myProjectsExpanded && myProjectsTree.length > 0 ? (
                    <div style={{ paddingLeft: '14px', marginTop: '2px', marginBottom: '4px' }}>
                      <TreeWidget
                        nodes={myProjectsTree}
                        selectedId={selectedProjectId ?? null}
                        {...(onSelectTreeNode ? { onSelectNode: onSelectTreeNode } : {})}
                      />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </aside>
        ) : null}

        <main
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
          }}
        >
          <div
            style={{
              flex: 1,
              padding: 'var(--cwos-space-6)',
              paddingBottom: hideBottomSearchComposer ? 'var(--cwos-space-6)' : '88px',
            }}
          >
            {children}
          </div>

          {!hideBottomSearchComposer ? (
            <div
              style={{
                borderTop: '1px solid var(--cwos-border-subtle)',
                background: 'var(--cwos-bg-canvas)',
                padding: '12px var(--cwos-space-6)',
              }}
            >
              <form
                onSubmit={handleSearchSubmit}
                role="search"
                aria-label="Context Ask or Search"
                style={{ display: 'flex', gap: '8px', maxWidth: '780px' }}
              >
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={bottomSearchPlaceholder}
                  aria-label={bottomSearchPlaceholder}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: 'var(--cwos-radius-md)',
                    border: '1px solid var(--cwos-border-strong)',
                    background: 'var(--cwos-bg-elevated)',
                    color: 'var(--cwos-fg-primary)',
                    fontSize: 'var(--cwos-text-sm)',
                    fontFamily: 'inherit',
                  }}
                />
                <Button type="submit" size="sm" variant="primary">
                  Ask / Search
                </Button>
              </form>
            </div>
          ) : null}
        </main>
      </div>
    </div>
  );
}
