const layerLine = /^\s*([0-9a-f]{12}) (Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete)\b/;
/** A layer is downloaded and then unpacked. */
const steps = 2;
const settling = 2000;

/** Reads what Compose writes while it pulls. It names every layer but never a total, so this is the share of steps that are done. */
export function readPullProgress(report: (percent: number) => void, now = () => Date.now()) {
  const layers = new Map<string, number>();
  let rest = '';
  let started: number | undefined;
  let last = -1;
  let reported = 0;
  return (chunk: string) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop()?.slice(-1024) ?? '';
    for (const line of lines) {
      const [, id, text] = layerLine.exec(line) ?? [];
      if (!id || !text) continue;
      started ??= now();
      const done = text === 'Pull complete' ? 2 : text === 'Download complete' || text === 'Extracting' ? 1 : 0;
      layers.set(id, Math.max(layers.get(id) ?? 0, done));
    }
    // The images name their layers one after the other in the first moments. Before that the share would fall back.
    if (started === undefined || now() - started < settling || now() - reported < settling) return;
    const done = [...layers.values()].reduce((sum, value) => sum + value, 0);
    const percent = Math.floor((done / (layers.size * steps)) * 100);
    if (percent <= last) return;
    last = percent;
    reported = now();
    report(percent);
  };
}
