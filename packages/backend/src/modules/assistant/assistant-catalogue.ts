import { pairedTool } from './assistant-peer';
import { dialogs, describeInside } from './assistant-dialog';
import { powerActions } from './assistant-power';
import { objectSchema } from '../agent-access/agent-input';
import { themeTools } from '../agent-access/theme-tools';
import { reviews } from './assistant-appearance';

export const target = { id: { type: 'string', maxLength: 60, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' } } as const;
export const publication = {
  ...target,
  version: { type: 'string', enum: ['draft', 'installed'] },
  notes: { type: 'string', maxLength: 2000 },
} as const;
export const save = themeTools.save_theme_draft;
const descriptions: Record<string, string> = {
  disk_use: 'Raw disk diagnostics, categories and scan progress. For disk or folder questions use show_view source storage directly.',
  diagnose_app: 'Ranked causes, evidence, health, exits, logs and fixes. Include app even for failed installs to check name conflicts.',
  get_server_settings:
    'Network and general settings. Confirm address and recovery before network changes. Change with tool.set_server_settings, e.g. {timeZone:"Europe/Oslo"}.',
  search_apps: 'Find store apps by name or purpose. Results include sources and installed state. Pass next as cursor. Set prepare for installation.',
  install_app:
    'Install using repository and fields from search_apps with prepare or get_app. Retry can remove only verified empty stopped containers, keeping data and volumes.',
  list_apps: 'URLs by network, status, last failure or stop, updates. Search by name or name:store. Pass next as cursor.',
  get_app_logs:
    'Last lines from this app or, without app, Orbis. For other containers use tool.list_docker_apps then tool.get_docker_app_logs {id,container}.',
  get_look: 'Current theme, colours, mode and choices. Use choose_look directly for a known preset.',
  choose_look: 'Apply clean preset or theme by name, e.g. {look:"Graphite"}, {look:"default"} or {mode:"dark"}.',
  change_windows: 'Set only what changes, e.g. {window:"Jellyfin",width:1200,height:800} or {opens:"tab"} for all.',
  change_bars: 'Top order and bottom dock. Set only changes, e.g. {bottom:"corner",hides:"automatic"}.',
  change_home: 'Pin or unpin by app name. Apply changes in order, e.g. {changes:[{item:"ai-usage",size:"small",after:"disks"}]}.',
  save_desktop_preferences:
    'Use revision and changed fields from tool.get_desktop_preferences, e.g. preferences {serverName:"Cedar"}. Lists replace.',
  get_memory_lane:
    'Moments, apps, schedule, free space, problems and restore arguments. Use app for its latest restore. For files use tool.search_memory_lane {name,when:"latest"} or tool.browse_memory_lane {app,when,folder}.',
  back_up_to_memory_lane:
    'Back up the whole server now. Stops running apps and requires approval. Schedule with tool.schedule_memory_lane {every:"day",time:"02:00"} in server time.',
  control_app: 'Start, stop or restart by name. Returns the task outcome.',
  open_app: 'Open a running app by name in Orbis.',
  list_orbis_actions:
    'Find settings, backup, restore, transfer, pairing, updates, themes, widgets, network, accounts or other tools. Use short keywords or exact name (without tool.) for schemas.',
  run_orbis_action:
    'Call known actions directly, e.g. task_alerts or sentinel_status. Search unknown names with list_orbis_actions. For tool.* send arguments in body. Use named text params and query, private references in proof.',
  current_work: 'Resume with mode, steps and recent dashboard data. Missing data is unknown.',
  ask_person:
    'Supply options or fields for missing information. Never offer approval options. Call the action directly or send tool and arguments here.',
  get_server: 'IP, HTTPS, Tailscale and diagnostics. For status, hardware or reachability use show_view source server directly.',
};

type Listed = { name: string; description: string; inputSchema: ReturnType<typeof objectSchema> };
export function catalogue(tools: Listed[], owner: boolean) {
  tools.push(...Object.entries(dialogs).map(describeInside));
  tools.push({
    name: 'save_theme_draft',
    description:
      'Save a new theme for review. To edit an installed theme, first tool.clone_theme, then send new rules as addCss with onto for that draft and its digest as replaces. Keep its id, author and licence.',
    inputSchema: objectSchema(save?.input ?? {}),
  });
  if (owner)
    tools.push({
      name: 'publish_theme',
      description:
        'Only when asked, request approval to publish a theme saved in this conversation. Use draft by default. Without GitHub, prepare a ZIP for the owner.',
      inputSchema: objectSchema(publication, ['id']),
    });
  for (const [name, power] of Object.entries(powerActions))
    if (name !== 'restart_server')
      tools.push({
        name,
        description: `Ask for a separate confirmation. ${power.effect} ${power.resume} Wait for Orbis to report the outcome.`,
        inputSchema: objectSchema({}),
      });
  for (const [name, title] of Object.entries(reviews))
    if (name !== 'activate_theme')
      tools.push({
        name,
        description: `Ask the person to ${title}.${name === 'install_theme' ? ' Then choose_look puts it on.' : ''}`,
        inputSchema: objectSchema(target, ['id']),
      });
  for (const tool of tools)
    if (pairedTool(tool.name)) {
      tool.inputSchema.properties = {
        ...tool.inputSchema.properties,
        server: { type: 'string', maxLength: 64 },
      };
    }
  tools.push({
    name: 'list_servers',
    description: 'List paired servers, addresses, roles, online status, versions and incoming assistant permissions.',
    inputSchema: objectSchema({ server: { type: 'string', maxLength: 64 } }),
  });
  return tools.map(({ name, description, inputSchema }) => ({
    name,
    description: descriptions[name] ?? description,
    inputSchema,
  }));
}
