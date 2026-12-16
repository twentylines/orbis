/** Keep the list footprint while the first response is pending. */
export function LoadingRows({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div className="orbis-loading-rows">
      <output className="visually-hidden">{label}</output>
      {Array.from({ length: rows }, (_, row) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Placeholder slots have no data identity.
        <div key={row} aria-hidden="true">
          <span className="orbis-skeleton" />
          <span className="orbis-skeleton" />
          <span className="orbis-skeleton" />
        </div>
      ))}
    </div>
  );
}
