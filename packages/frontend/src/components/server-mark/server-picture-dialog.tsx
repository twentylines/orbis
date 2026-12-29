import { serverColours, serverPictures, type ServerColour, type ServerLook, type ServerPicture as Device } from '@runtipi/common/schemas/cluster';
import { useThemed } from '@/modules/themes/theme-box';
import { useMutation } from '@tanstack/react-query';
import { type RefObject, useRef, useState } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { Grow } from '@/components/ui/Grow/Grow';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { clusterRequest, useCluster } from '@/desktop/cluster';
import { distributionNames, OperatingSystemArtwork } from '@/modules/updates/pages/operating-system-artwork';
import { ownPicture } from './own-picture';
import { colourOf, lookOf } from './server-mark';
import { paintOf, ServerPicture } from './server-picture';
import './server-picture-dialog.css';

const devices: Record<Device, string> = {
  server: 'Server',
  tower: 'Tower',
  mini: 'Mini PC',
  nas: 'NAS',
  laptop: 'Laptop',
  desktop: 'Desktop',
  board: 'Small board',
  router: 'Router',
  console: 'Games',
  phone: 'Phone',
  cloud: 'Cloud',
  home: 'Home',
};
type Change = { look: ServerLook | null; picture?: string };

function Choices({ id }: { id: string }) {
  const { data, refetch } = useCluster();
  const saved = lookOf(data, id);
  const change = useMutation({
    mutationFn: (body: Change) => clusterRequest(`/servers/${encodeURIComponent(id)}/look`, 'PUT', body),
    onSettled: () => refetch(),
  });
  const look = change.isPending ? change.variables.look : saved;
  const [tab, setTab] = useState<'device' | 'system'>(saved?.kind === 'system' ? 'system' : 'device');
  const [problem, setProblem] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const device = look?.kind === 'device' ? look.device : undefined;
  const colour: ServerColour = look?.kind === 'device' ? look.colour : colourOf(data, id);
  const choose = (next: Change) => {
    setProblem('');
    change.mutate(next);
  };
  const upload = async (chosen: File | undefined) => {
    if (!chosen) return;
    try {
      choose({ picture: await ownPicture(chosen), look: { kind: 'picture' } });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'This picture could not be used.');
    }
  };
  const themed = useThemed();
  const wrong = problem || change.error?.message;
  return (
    <div className="server-look" data-themed={themed || undefined}>
      <SelectionGroup className="equal-choice" role="group" aria-label="Kind of picture">
        <button part="button" type="button" aria-pressed={tab === 'device'} onClick={() => setTab('device')}>
          <span className="orbis-control-label">Devices</span>
        </button>
        <button part="button" type="button" aria-pressed={tab === 'system'} onClick={() => setTab('system')}>
          <span className="orbis-control-label">Systems</span>
        </button>
      </SelectionGroup>
      <Grow step={tab}>
        {tab === 'device' ? (
          <>
            <fieldset className="server-look-grid" aria-label="Device">
              {serverPictures.map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-label={devices[name]}
                  aria-pressed={device === name}
                  onClick={() => choose({ look: { kind: 'device', device: name, colour } })}
                >
                  <ServerPicture device={name} colour={colour} />
                </button>
              ))}
            </fieldset>
            <fieldset className="server-look-colours" aria-label="Colour">
              {serverColours.map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-label={name[0]?.toUpperCase() + name.slice(1)}
                  aria-pressed={colour === name}
                  style={{ color: paintOf(name) }}
                  onClick={() => choose({ look: { kind: 'device', device: device ?? 'server', colour: name } })}
                />
              ))}
            </fieldset>
          </>
        ) : (
          <fieldset className="server-look-grid" aria-label="System">
            {distributionNames.map((name) => (
              <button
                key={name}
                type="button"
                aria-label={name}
                aria-pressed={look?.kind === 'system' && look.system === name}
                onClick={() => choose({ look: { kind: 'system', system: name } })}
              >
                <OperatingSystemArtwork compact name={name} />
              </button>
            ))}
          </fieldset>
        )}
      </Grow>
      {wrong ? <InlineFeedback>{wrong}</InlineFeedback> : null}
      <div className="server-look-actions">
        <Button type="button" variant="outline" disabled={change.isPending} onClick={() => file.current?.click()}>
          Own picture
        </Button>
        <Button type="button" variant="outline" disabled={!look || change.isPending} onClick={() => choose({ look: null })}>
          Automatic
        </Button>
        <input
          ref={file}
          type="file"
          accept="image/*"
          hidden
          aria-label="Own picture"
          onChange={(event) => {
            void upload(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
      </div>
    </div>
  );
}

export function ServerPictureDialog({
  server,
  from,
  onClose,
}: {
  server: { id: string; name: string } | null;
  from: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const last = useRef(server);
  if (server) last.current = server;
  const shown = last.current;
  return (
    <Dialog open={server !== null} onOpenChange={(open) => !open && onClose()}>
      <PressedDialogContent size="sm" from={from} className="server-look-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Picture of {shown?.name}</DialogTitle>
        </DialogHeader>
        {shown ? <Choices key={shown.id} id={shown.id} /> : null}
      </PressedDialogContent>
    </Dialog>
  );
}
