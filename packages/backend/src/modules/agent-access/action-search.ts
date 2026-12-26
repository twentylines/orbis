const aliases: Record<string, string> = {
  disk_use: "disk storage space usage use used free folders largest docker cache btrfs snapshots what's what is taking up my tell me",
  get_server:
    'server ip address url link hostname network lan https ssl certificate setup turn on dns diagnostics processes disk storage cpu memory services',
  get_app: 'app ip address url link ports settings env',
  list_apps: 'app addresses urls ip link outside reach remote stopped failed why',
  get_server_settings: 'ip address network proxy hostname domain dns https port forward authentication',
  set_server_settings: 'change network proxy dns port hostname domain https turn on',
  change_app_settings: 'change port env configure app domain https',
  platform_access: 'server network address ip url link outside tailscale vpn',
  app_access: 'app addresses ip url link outside tailscale vpn',
  sign_in: 'who can sign in login accounts users security passkeys two factor authentication passwords guest dashboard',
  account_security: 'backup authentication policy',
  cluster: 'paired servers addresses url roles',
  task_alerts: 'notifications warnings errors failed tasks',
  acknowledge_alerts: 'notifications mark read dismiss warnings',
  get_updates: 'is there an update orbis version release channel',
  back_up_app: 'backup app now',
  list_system_updates: 'update packages operating system',
  get_app_logs: 'server app logs diagnostics failure',
};
export function matchesAction(search: unknown, name: string, route = '') {
  const plain = (text: string) =>
    text
      .toLowerCase()
      .replace(/[-_/.]+/g, ' ')
      .trim();
  const query = plain(String(search ?? ''));
  if (!query || plain(name).includes(query) || (route && plain(route).includes(query))) return true;
  if (!Object.hasOwn(aliases, name)) return false;
  const words = new Set(plain(`${name} ${aliases[name] ?? ''}`).split(' '));
  return query.split(/\s+/).every((word) => words.has(word) || words.has(`${word}s`));
}
