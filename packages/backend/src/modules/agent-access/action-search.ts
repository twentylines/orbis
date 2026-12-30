const aliases: Record<string, string> = {
  offer_download: 'files zip archive mods folder download export share upload',
  list_app_files: 'search find mods folders mounts live',
  list_server_files: 'search find folders host',
  read_file: 'files upload archive zip jar tar pictures pdf',
  read_app_file: 'files live mods archive zip jar tar contents',
  save_file: 'files upload write mods',
  disk_overview: 'disks partitions drives devices inventory UUID filesystem labels mount points',
  disk_use:
    "disk storage space usage use used free folders largest docker cache btrfs snapshots what's whats what is taking takes up my tell me on how full it",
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
  ssh_status: 'remote terminal shell console login linux sign in',
  lockdown_status: 'locked devices sign in wrong passwords security',
  lockdown_mode: 'lock down devices sign in wrong passwords brute force security limit turn on off',
  end_lockdown: 'stop lock down unlock sign in',
  ssh_access: 'remote terminal shell console login linux sign in turn on off enable disable',
  account_security: 'backup authentication policy',
  cluster: 'paired servers addresses url roles',
  task_alerts: 'notifications warnings errors failed tasks',
  acknowledge_alerts: 'notifications mark read dismiss warnings',
  get_updates: 'is there an update orbis version release channel',
  back_up_app: 'backup app now',
  list_system_updates: 'update packages operating system',
  get_desktop: 'look windows wallpaper background bars dock icons desktop',
  get_look: 'look theme colours palette preset appearance mode dark light which showing',
  choose_look: 'look theme colour preset switch use apply dark light mode graphite default normal original reset revert back',
  change_colours: 'colours colour theme palette accent background text wallpaper bars own custom edit make style',
  search_wallpapers: 'find search wallpaper wallpapers photo photos background picture landscape internet online',
  clone_theme: 'copy clone theme pack draft edit files',
  change_colour_presets: 'colour presets rename delete duplicate own',
  get_home: 'home screen widgets tiles cards pinned apps layout',
  change_windows: 'window size position maximise full screen tab open apps',
  open_app: 'launch open app browser',
  change_home: 'home screen widget tile card pin unpin to from app add remove move resize',
  change_bars: 'menu bar top bar bottom bar dock taskbar order hide',
  set_wallpaper: 'background picture desktop image dim blur',
  change_desktop_icons: 'desktop icons recycle bin restore',
  change_desktop_widgets: 'desktop widgets clock add remove move resize place classic theme',
  save_desktop_preferences: 'undo look appearance desktop settings',
  get_memory_lane: 'backups history moments snapshots time machine last next schedule recovery key',
  browse_memory_lane: 'backup contents files folders yesterday',
  search_memory_lane: 'find file in backups restore deleted',
  back_up_to_memory_lane: 'back up now server backup snapshot',
  schedule_memory_lane: 'automatic backup every night day week time schedule',
  diagnose_app: 'why stopped broken fails crashing containers logs errors out of memory port in use',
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
