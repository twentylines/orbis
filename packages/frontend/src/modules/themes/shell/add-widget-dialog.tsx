import { type DesktopWidget, maximumDesktopWidgets } from '@runtipi/common/schemas/desktop-widgets';
import { deskSizes } from '@runtipi/common/schemas/theme/basics';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useWidgetList, useWidgetPlace } from '@/modules/widgets/widget-data';
import { Widget } from '@/modules/widgets/widget-view';
import { useDeskWidgets } from './desk-widgets-here';

type Offer = Pick<DesktopWidget, 'widget' | 'size' | 'only'> & { name: string };

/** Every widget that can stand on the desktop, as it will look there. Those of Home come first. */
export function AddWidgetDialog({ close }: { close: () => void }) {
  const list = useWidgetList();
  const home = useWidgetPlace('home');
  const { grid } = useDesktopPreferences().preferences.workspace;
  const { add, full } = useDeskWidgets();
  const offers = (list.data?.widgets ?? []).flatMap(({ id, active }): Offer[] => {
    const size = deskSizes.find((one) => active?.manifest?.sizes.includes(one));
    return active?.ok && active.manifest && size ? [{ widget: id, name: active.manifest.name, size }] : [];
  });
  const placed = new Map(
    home.content.widgets.flatMap(({ key, widget }): [string, Offer][] => {
      const only = grid?.only?.[key];
      const offer = offers.find((one) => one.widget === widget);
      return offer ? [[`${widget} ${only ?? ''}`, { ...offer, ...(only !== undefined && { only, name: `${offer.name}: ${only}` }) }]] : [];
    }),
  );
  const onHome = [...placed.values()];
  const others = offers.filter(({ widget }) => !onHome.some((one) => one.widget === widget));
  const waits = list.isPending || (!home.ready && !home.problem);
  const groups = [
    { title: 'On Home', offers: onHome },
    { title: onHome.length ? 'More' : 'Widgets', offers: others },
  ].filter((group) => group.offers.length);
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent data-dialog="add-widget" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Add widget</DialogTitle>
        </DialogHeader>
        <div part="dialog.body" className="orbis-dialog-section add-widget">
          {full ? <p>{`There is room for ${maximumDesktopWidgets} widgets. Remove one first.`}</p> : null}
          {list.isError ? <p role="alert">{list.error.message}</p> : waits ? <LoadingRows label="Loading widgets" /> : null}
          {(waits ? [] : groups).map(({ title, offers }) => (
            <section key={title} aria-label={title}>
              <h3 part="gallery.title">{title}</h3>
              <div className="add-widget-offers">
                {offers.map(({ name, ...offer }) => (
                  <div key={`${offer.widget} ${offer.only ?? ''}`} part="gallery.item" className="add-widget-offer">
                    <div part="desktop.widget" className="desktop-widget" data-size={offer.size} inert>
                      <Widget id={offer.widget} size={offer.size} only={offer.only} />
                    </div>
                    <span part="gallery.item.label">{name}</span>
                    <button
                      type="button"
                      className="add-widget-press"
                      aria-label={`Add ${name}`}
                      disabled={full}
                      onClick={() => {
                        add(offer);
                        close();
                      }}
                    />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
