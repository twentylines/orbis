import { AppLogo } from '@/components/app-logo/app-logo';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/ContextMenu/ContextMenu';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import type { CustomLink } from '@/types/app.types';
import { IconEdit, IconTrash } from '@tabler/icons-react';
import { Suspense, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import './link-tile.css';

const addLinkDialog = createLazy(
  () => import('../dialogs/add-link/add-link-dialog'),
  (module) => module.AddLinkDialog,
);
const AddLinkDialog = addLinkDialog.Component;
const deleteLinkDialog = createLazy(
  () => import('../dialogs/delete-link/delete-link-dialog'),
  (module) => module.DeleteLinkDialog,
);
const DeleteLinkDialog = deleteLinkDialog.Component;

type LinkTileProps = {
  link: CustomLink;
};

export const LinkTile: React.FC<LinkTileProps> = ({ link }) => {
  const { t, i18n } = useTranslation();

  const linkAnchor = useRef<HTMLDivElement>(null);
  const addLinkDisclosure = useDisclosure();
  const deleteLinkDisclosure = useDisclosure();
  const addLinkOpened = useOpenedOnce(addLinkDisclosure.isOpen);
  const deleteLinkOpened = useOpenedOnce(deleteLinkDisclosure.isOpen);
  useIdlePreload(addLinkDialog.preload);
  useIdlePreload(deleteLinkDialog.preload);

  const handleEdit = () => {
    addLinkDisclosure.open();
  };

  const handleDelete = () => {
    deleteLinkDisclosure.open();
  };

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div ref={linkAnchor} className="app-link-tile" data-testid={`link-tile-${link.title}`}>
            <div part="card app" className="card card-sm card-link">
              <div className="card-body d-flex align-items-start gap-3 app-link-tile-body">
                <AppLogo part="app.icon" url={link.iconUrl || ''} size={60} />
                <div className="app-link-tile-copy" lang={i18n.resolvedLanguage ?? i18n.language}>
                  <span part="app.label" className="fw-bolder">
                    {link.title}
                  </span>
                  {link.description?.length !== 0 && (
                    <div part="app.detail" className="text-muted text-break">
                      {link.description}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onPointerEnter={addLinkDialog.preload} onFocus={addLinkDialog.preload} onClick={handleEdit}>
            <IconEdit size={15} className="me-1" />
            <span className="orbis-control-label">{t('LINKS_EDIT_CONTEXT_MENU')}</span>
          </ContextMenuItem>
          <ContextMenuItem asks data-destructive onPointerEnter={deleteLinkDialog.preload} onFocus={deleteLinkDialog.preload} onSelect={handleDelete}>
            <IconTrash size={15} className="me-1" />
            <span className="orbis-control-label">{t('LINKS_DELETE_CONTEXT_MENU')}</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {addLinkOpened ? (
        <Suspense fallback={null}>
          <AddLinkDialog anchor={linkAnchor} isOpen={addLinkDisclosure.isOpen} onClose={addLinkDisclosure.close} link={link} />
        </Suspense>
      ) : null}
      {deleteLinkOpened ? (
        <Suspense fallback={null}>
          <DeleteLinkDialog isOpen={deleteLinkDisclosure.isOpen} onClose={deleteLinkDisclosure.close} linkTitle={link.title} linkId={link.id} />
        </Suspense>
      ) : null}
    </>
  );
};
