export function DelayedRouteLoading({ label = 'Loading page…' }: { label?: string }) {
  return (
    <output className="desktop-route-loading" data-section-loading>
      <span className="desktop-route-loading-lines" aria-hidden="true">
        <span className="orbis-skeleton" />
        <span className="orbis-skeleton" />
        <span className="orbis-skeleton" />
      </span>
      <span className="visually-hidden">{label}</span>
    </output>
  );
}
