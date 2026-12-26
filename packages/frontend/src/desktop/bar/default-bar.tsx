import { AskBar } from '../ask-bar';
import { AtlasChip } from './atlas-chip';
import { BarStatus } from './bar-status';
import { TaskIsland } from './task-island';
import './bar.css';

/** The top bar of the look of Orbis. It stands on the edges of the cards of Home and is made of the same glass. */
export function DefaultBar({ page, leaving, onLogout }: { page: string; leaving: boolean; onLogout: () => void }) {
  return (
    <header className="desktop-system-bar bar">
      <span className="workspace-widget-material bar-glass" aria-hidden="true" />
      <div className="bar-start">
        <AtlasChip page={page} leaving={leaving} onLogout={onLogout} />
        <TaskIsland />
      </div>
      <AskBar card />
      <div className="bar-end">
        <BarStatus />
      </div>
    </header>
  );
}
