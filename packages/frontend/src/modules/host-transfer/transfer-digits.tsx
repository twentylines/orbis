import './transfer-digits.css';

/** The number two servers show at once. It differs when somebody stands between them. */
export function TransferDigits({ value }: { value: string }) {
  return (
    <div className="transfer-digits" role="img" aria-label={`Number ${[...value].join(' ')}`}>
      <span aria-hidden="true">{value.slice(0, 3)}</span>
      <span aria-hidden="true">{value.slice(3)}</span>
    </div>
  );
}
