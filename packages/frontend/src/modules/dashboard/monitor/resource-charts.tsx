import type { ReactNode } from 'react';
import { hostCpuPercent } from '@/desktop/telemetry';
import { usagePercent } from '../components/system-readings';
import { ChartPane, RangeChoices } from './chart';
import { type Board, highest, speed, useNetworkRecorded, useRange, useRecorded, whole } from './readings';
import { accent, quiet } from './wave';

export const usedMemory = ({ sample }: Pick<Board, 'sample'>) => {
  const { totalBytes = null, availableBytes = null } = sample?.memory ?? {};
  return { total: totalBytes, available: availableBytes, used: totalBytes !== null && availableBytes !== null ? totalBytes - availableBytes : null };
};

function useControls(): [ReturnType<typeof useRange>[0], ReactNode] {
  const [range, onRange] = useRange();
  return [range, <RangeChoices key="range" range={range} onRange={onRange} />];
}

export function UseChart({ board, field }: { board: Board; field: 'cpu' | 'memory' }) {
  const [range, controls] = useControls();
  const { points, view, loading, trouble } = useRecorded(range);
  const { used, total } = usedMemory(board);
  const now = field === 'cpu' ? hostCpuPercent(board.sample?.cpu) : usagePercent(used, total);
  const label = field === 'cpu' ? 'CPU' : 'Memory';
  return (
    <ChartPane
      id={`${field}${range}`}
      label={`${label} use`}
      series={[{ key: field, label, color: accent, fill: true, points: points(field), text: whole, now }]}
      max={100}
      {...{ view, loading, trouble, controls }}
    />
  );
}

export function NetworkChart({ board }: { board: Board }) {
  const [range, controls] = useControls();
  const { download, upload, view, loading, trouble } = useNetworkRecorded(range, board);
  return (
    <ChartPane
      id={`network${range}`}
      label="Network"
      series={[
        { key: 'down', label: 'Download', color: accent, fill: true, points: download, text: speed, now: board.network?.rxBytesPerSecond },
        { key: 'up', label: 'Upload', color: quiet, points: upload, text: speed, now: board.network?.txBytesPerSecond },
      ]}
      max={highest(download, upload)}
      {...{ view, loading, trouble, controls }}
    />
  );
}
