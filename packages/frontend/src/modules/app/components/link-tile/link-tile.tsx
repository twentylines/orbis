import { AppLogo } from '@/components/app-logo/app-logo';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/ContextMenu/ContextMenu';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import type { CustomLink } from '@/types/app.types';
import { IconEdit, IconTrash } from '@tabler/icons-react';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { AddLinkDialog } from '../dialogs/add-link/add-link-dialog';
import { DeleteLinkDialog } from '../dialogs/delete-link/delete-link-dialog';
import './link-tile.css';

type LinkTileProps = {
  link: CustomLink;
};

export const LinkTile: React.FC<LinkTileProps> = ({ link }) => {
  const { t, i18n } = useTranslation();

  const linkAnchor = useRef<HTMLDivElement>(null);
  const addLinkDisclosure = useDisclosure();
  const deleteLinkDisclosure = useDisclosure();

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
            <div className="card card-sm card-link">
              <div className="card-body d-flex align-items-start gap-3 app-link-tile-body">
                <AppLogo url={link.iconUrl || ''} size={60} />
                <div className="app-link-tile-copy" lang={i18n.resolvedLanguage ?? i18n.language}>
                  <span className="fw-bolder">{link.title}</span>
                  {link.description?.length !== 0 && <div className="text-muted text-break">{link.description}</div>}
                </div>
              </div>
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onClick={handleEdit}>
            <IconEdit size={15} className="me-1" />
            <span className="orbis-control-label">{t('LINKS_EDIT_CONTEXT_MENU')}</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={handleDelete}>
            <IconTrash size={15} className="me-1" />
            <span className="orbis-control-label">{t('LINKS_DELETE_CONTEXT_MENU')}</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <AddLinkDialog anchor={linkAnchor} isOpen={addLinkDisclosure.isOpen} onClose={addLinkDisclosure.close} link={link} />
      <DeleteLinkDialog isOpen={deleteLinkDisclosure.isOpen} onClose={deleteLinkDisclosure.close} linkTitle={link.title} linkId={link.id} />
    </>
  );
};
