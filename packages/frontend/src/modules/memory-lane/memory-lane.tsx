import './memory-lane.css';
import { createPortal } from 'react-dom';
import { useLook } from '@/modules/themes/active-look';
import { LaneScene } from './lane-scene';
import { LaneSourceContext, type LaneSource } from './lane-source';
import { useMemoryLane } from './use-memory-lane';

export type MemoryLaneProps = {
  source: LaneSource;
  /** Opens the lane on the moments of this app only. */
  app?: string | null;
  /** Travels to this moment once the lane is open. */
  moment?: string | null;
  onClose: () => void;
};

/** Memory Lane over everything. A theme with its own scene draws it; otherwise the orbit sky of Orbis does. */
export default function MemoryLane({ source, app = null, moment = null, onClose }: MemoryLaneProps) {
  const lane = useMemoryLane(source, { app, moment, onLeave: onClose });
  const Scene = useLook()?.theme?.memoryLane ?? LaneScene;
  return createPortal(
    <LaneSourceContext.Provider value={source}>
      <Scene lane={lane} />
    </LaneSourceContext.Provider>,
    document.body,
  );
}
