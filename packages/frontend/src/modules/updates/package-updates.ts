export type PackageCandidate = { name: string; installedVersion: string; candidateVersion: string; ready?: boolean };
export const packageUpdateLimit = 1000;
const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type PackagePlan = {
  planId: string;
  createdAt: number;
  expiresAt: number;
  selected: PackageCandidate[];
  operations: Array<{ name: string; candidateVersion: string; action: 'install' | 'upgrade' }>;
};
export type PackageReview = Pick<PackagePlan, 'planId' | 'expiresAt'> & { extras: PackagePlan['operations']; selectedCount: number };
export type StartedPackageUpdate = { jobId: string; state: 'queued' | 'running' };
export type PackageUpdateRequest = <T>(path: string, body: object) => Promise<T>;

export function selectedPackageNames(available: readonly PackageCandidate[], chosen: readonly string[] | null) {
  const names = new Set(available.filter((item) => item.ready === true).map((item) => item.name));
  return chosen === null
    ? [...names].slice(0, packageUpdateLimit)
    : [...new Set(chosen)].filter((name) => names.has(name)).slice(0, packageUpdateLimit);
}

export function packageRestartRequired(
  inventory: { available: boolean; rebootRequired?: boolean } | undefined,
  restart: { available: boolean; rebootRequired?: boolean } | undefined,
) {
  return inventory?.available === true && inventory.rebootRequired === true && restart?.available === true && restart.rebootRequired === true;
}

export async function startPackageUpdate(
  selected: readonly PackageCandidate[] | { fullUpgradeCount: number; packages: readonly PackageCandidate[] },
  request: PackageUpdateRequest,
  stage: (value: 'checking' | 'starting') => void = () => undefined,
  now: () => number = Date.now,
): Promise<StartedPackageUpdate | PackageReview> {
  const full = 'fullUpgradeCount' in selected;
  const visible = full ? selected.packages : selected;
  const count = full ? selected.fullUpgradeCount : visible.length;
  const wanted = new Map(visible.map((item) => [item.name, { ...item }]));
  if (!full && (!wanted.size || wanted.size > packageUpdateLimit || wanted.size !== count))
    throw new Error(`Choose between 1 and ${packageUpdateLimit} distinct package updates.`);
  stage('checking');
  const plan = await request<PackagePlan>('packages/plan', full ? { fullUpgrade: true } : { names: [...wanted.keys()] });
  const changed = 'The package list changed and was refreshed. Try again.';
  if (
    !plan ||
    !identifier.test(plan.planId) ||
    !Number.isFinite(plan.createdAt) ||
    plan.createdAt <= 0 ||
    !Number.isFinite(plan.expiresAt) ||
    plan.expiresAt <= plan.createdAt ||
    plan.expiresAt - plan.createdAt > 900 ||
    plan.expiresAt * 1000 <= now() ||
    !Array.isArray(plan.selected) ||
    !count ||
    plan.selected.length !== count ||
    !plan.selected.every((item) => item?.name && item.installedVersion && item.candidateVersion && (!full || item.ready === true)) ||
    !Array.isArray(plan.operations) ||
    !plan.operations.length ||
    !plan.operations.every(
      (item) => item && typeof item.name === 'string' && typeof item.candidateVersion === 'string' && ['install', 'upgrade'].includes(item.action),
    )
  )
    throw new Error(changed);
  const reviewed = new Map(plan.selected.map((item) => [item.name, item]));
  const upgrades = new Map(plan.operations.filter((item) => item.action === 'upgrade').map((item) => [item.name, item.candidateVersion]));
  if (
    reviewed.size !== count ||
    ![...wanted.values()].every((item) => {
      const candidate = reviewed.get(item.name);
      return candidate && candidate.installedVersion === item.installedVersion && candidate.candidateVersion === item.candidateVersion;
    }) ||
    !plan.selected.every((item) => upgrades.get(item.name) === item.candidateVersion)
  )
    throw new Error(changed);
  const extras = plan.operations.filter((item) => item.action === 'install' || !reviewed.has(item.name));
  if (extras.length) return { planId: plan.planId, expiresAt: plan.expiresAt, extras, selectedCount: count };
  stage('starting');
  return applyPackageUpdate(plan, request, now);
}

export async function applyPackageUpdate(plan: Pick<PackagePlan, 'planId' | 'expiresAt'>, request: PackageUpdateRequest, now = Date.now) {
  if (!identifier.test(plan.planId) || !Number.isFinite(plan.expiresAt) || plan.expiresAt * 1000 <= now())
    throw new Error('The package review expired. Check for updates again.');
  const accepted = await request<StartedPackageUpdate>('packages/apply', { planId: plan.planId });
  if (!accepted || !identifier.test(accepted.jobId) || accepted.jobId !== plan.planId || !['queued', 'running'].includes(accepted.state))
    throw new Error('The update start was not confirmed. Check package progress before trying again.');
  return accepted;
}
