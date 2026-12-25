import { Button } from '@/components/ui/Button';
import { leaveForGood } from '@/lib/departure';
import { openPages } from './open-pages';

/** After an update a page can need files that are gone. Beside other windows nothing reloads by itself. */
export function ReloadOffer() {
  const pages = openPages();
  if (!pages) return null;
  const reload = async () => {
    if (!(await pages.mayLeave())) return;
    leaveForGood();
    window.location.reload();
  };
  return (
    <Button variant="outline" onClick={() => void reload()}>
      Reload Orbis
    </Button>
  );
}
