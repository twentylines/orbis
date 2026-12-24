import { IconSearch } from '@tabler/icons-react';
import { Suspense, useEffect, useRef, useState } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import { commandSearchEvent, commandSearchScope } from './command-search-event';
import './command-search.css';

type SearchScope = 'all' | 'apps' | 'actions' | 'settings' | 'monitor' | 'store';

const commandSearchDialog = createLazy(
  () => import('./command-search-dialog'),
  (module) => module.CommandSearchDialog,
);

export function CommandSearch() {
  const [activated, setActivated] = useState<{ scope: SearchScope; returnFocus: HTMLElement | null } | null>(null);
  const bufferedQuery = useRef('');
  const stubButton = useRef<HTMLButtonElement>(null);

  useIdlePreload(commandSearchDialog.preload, !activated);

  useEffect(() => {
    if (activated) return;
    const activate = (scope: SearchScope) => {
      const current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const returnFocus = current && current !== stubButton.current ? current : null;
      commandSearchDialog.preload();
      setActivated({ scope, returnFocus });
    };
    const requested = (event: Event) => {
      activate(commandSearchScope(event));
    };
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        activate('all');
      }
    };
    window.addEventListener(commandSearchEvent, requested);
    window.addEventListener('keydown', shortcut);
    return () => {
      window.removeEventListener(commandSearchEvent, requested);
      window.removeEventListener('keydown', shortcut);
    };
  }, [activated]);

  useEffect(() => {
    if (!activated || commandSearchDialog.getLoaded()) return;
    const capture = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Backspace') {
        bufferedQuery.current = bufferedQuery.current.slice(0, -1);
      } else if (event.key.length === 1) {
        bufferedQuery.current += event.key;
      }
    };
    window.addEventListener('keydown', capture);
    return () => window.removeEventListener('keydown', capture);
  }, [activated]);

  if (activated) {
    const Dialog = commandSearchDialog.Component;
    return (
      <Suspense fallback={<TriggerButton buttonRef={stubButton} onPreload={commandSearchDialog.preload} onActivate={() => undefined} />}>
        <Dialog
          initialOpen
          initialScope={activated.scope}
          initialReturnFocus={activated.returnFocus}
          consumeInitialQuery={() => {
            const text = bufferedQuery.current;
            bufferedQuery.current = '';
            return text;
          }}
        />
      </Suspense>
    );
  }

  return (
    <TriggerButton
      buttonRef={stubButton}
      onPreload={commandSearchDialog.preload}
      onActivate={() => {
        commandSearchDialog.preload();
        setActivated({ scope: 'all', returnFocus: null });
      }}
    />
  );
}

function TriggerButton({
  buttonRef,
  onPreload,
  onActivate,
}: {
  buttonRef: React.RefObject<HTMLButtonElement | null>;
  onPreload: () => void;
  onActivate: () => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className="desktop-search-trigger"
      aria-label="Search Orbis"
      data-search-open={false}
      data-search-closing={false}
      onPointerEnter={onPreload}
      onFocus={onPreload}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        onActivate();
      }}
    >
      <IconSearch size={20} aria-hidden="true" />
      <span>Search</span>
      <kbd>⌘/Ctrl K</kbd>
    </button>
  );
}
