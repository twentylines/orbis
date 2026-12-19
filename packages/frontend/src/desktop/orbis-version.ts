export function formatOrbisVersion(version: string): string {
  const prerelease = /^v?(\d+\.\d+\.\d+)-(beta|rc)\.(\d+)(?:\+[\w.-]+)?$/i.exec(version);
  if (prerelease?.[1]) {
    const stage = prerelease[2]?.toLowerCase();
    if (stage === 'rc') return prerelease[3] === '1' ? `${prerelease[1]} GC` : `${prerelease[1]} GC.${prerelease[3]}`;
    return `${prerelease[1]} ${stage} ${prerelease[3]}`;
  }
  return version.replace(/^v(?=\d+\.\d+\.\d+(?:$|[+-]))/, '');
}

export function orbisUpdateHeading(version: string | undefined): string {
  const base = version && /^v?(\d+\.\d+\.\d+)(?:$|[+-])/.exec(version)?.[1];
  return base ? `Orbis ${base}` : 'Updating Orbis';
}
