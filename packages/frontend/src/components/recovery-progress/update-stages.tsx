import './update-stages.css';

// Keep the same six positions before and after the maintenance responder
// takes over. Transfers can occur before confirmation or during preparation.
const stages = ['Prepare', 'Sentinel', 'Host', 'Orbis', 'Restart', 'Verify'] as const;
const positions = new Map<string, number>([
  ['updating-sentinel', 1],
  ['updating-host', 2],
  ['installing', 3],
  ['applying', 3],
  ['updating', 3],
  ['staged', 3],
  ['offline', 4],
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
    <ol className="recovery-update-stages" aria-label="Update stages">
      {stages.map((label, index) => (
        <li key={label} aria-current={stage === index ? 'step' : undefined} data-done={index < stage}>
          {label}
        </li>
      ))}
    </ol>
  );
}
