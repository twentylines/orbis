import type { AppStore } from '@/types/app.types';
import { type Choice, More } from '@/modules/themes/library/theme-actions';
import { useLayoutEffect, useRef, useState } from 'react';
import { DeleteAppStoreDialog } from '../delete-app-store-dialog/delete-app-store-dialog';
import { RenameAppStoreDialog } from '../rename-app-store-dialog/rename-app-store-dialog';
import { SettingToggleRow } from '../setting-rows/setting-rows';
import { useThemed } from '@/modules/themes/theme-box';
import { useAppStoreToggle } from './use-app-store-toggle';
import './app-stores.css';

type Question = { kind: 'rename' | 'delete'; open: boolean };

function StoreRow({ appStore }: { appStore: AppStore }) {
  const enabled = useAppStoreToggle(appStore);
  const menu = useRef<HTMLButtonElement>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const ask = (kind: Question['kind']) => () => setQuestion({ kind, open: true });
  const choices: Choice[] = [
    ['Rename', ask('rename'), 'asks'],
    ['Delete', ask('delete'), 'asks'],
  ];
  const dialog = { appStore, anchor: menu, onOpenChange: (open: boolean) => setQuestion((current) => current && { ...current, open }) };
  return (
    <>
      <SettingToggleRow
        id={`setting-store-${appStore.slug}`}
        label={appStore.name}
        detail={
          <a className="app-store-url" href={appStore.url} target="_blank" rel="noreferrer noopener nofollow">
            {appStore.url}
          </a>
        }
        toggle={enabled}
      >
        <More name={appStore.name} button={menu} disabled={enabled.pending} choices={choices} />
      </SettingToggleRow>
      <RenameAppStoreDialog {...dialog} open={question?.kind === 'rename' && question.open} />
      <DeleteAppStoreDialog {...dialog} open={question?.kind === 'delete' && question.open} />
    </>
  );
}

export const AppStoresTable = ({ appStores }: { appStores: AppStore[] }) => {
  const list = useRef<HTMLDivElement>(null);
  const themed = useThemed();
  // biome-ignore lint/correctness/useExhaustiveDependencies: List changes can move a focused control after dialog restoration.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== list.current && list.current?.contains(active))
      active.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  }, [appStores]);
  return (
    <div ref={list} className={themed ? 'sheet-list' : 'setting-rows app-stores'} data-dialog-focus-fallback="" tabIndex={-1}>
      {appStores.map((appStore) => (
        <StoreRow key={appStore.slug} appStore={appStore} />
      ))}
    </div>
  );
};
