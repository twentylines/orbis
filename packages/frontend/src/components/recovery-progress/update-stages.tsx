import './update-stages.css';

// Keep the same six positions before and after the maintenance responder
// takes over. Transfers can occur before confirmation or during preparation.
const stages = ['Checks', 'Sentinel', 'Host', 'Orbis', 'Restart', 'Verify'] as const;
const positions = new Map<string, number>([
  ['stopping', 3],
  ['snapshotting', 3],
  ['installing', 3],
  ['applying', 3],
  ['updating', 3],
  ['restarting', 4],
  ['starting', 4],
  ['verifying', 5],
  ['checking', 5],
  ['ready', 5],
]);

export function UpdateStages({ phase }: { phase: string }) {
  if (['recovering', 'failed', 'returned', 'interrupted', 'recovery-required'].includes(phase)) return null;
  const stage = positions.get(phase) ?? 0;
  return (
    <ol part="list" className="recovery-update-stages" aria-label="Update stages">
      {stages.map((label, index) => (
        <li key={label} part="list.item" aria-current={stage === index ? 'step' : undefined} data-done={index < stage}>
          {label}
        </li>
      ))}
    </ol>
  );
}
