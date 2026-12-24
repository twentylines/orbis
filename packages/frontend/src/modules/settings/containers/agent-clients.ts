type AgentClient = { label: string; hint: string; setup: (address: string, key: string) => string };

const json = (value: unknown) => JSON.stringify(value, null, 2);

export const agentClients = {
  'claude-code': {
    label: 'Claude Code',
    hint: 'Run this once in a terminal.',
    setup: (address, key) => `claude mcp add --scope user --transport http orbis ${address} --header "Authorization: Bearer ${key}"`,
  },
  codex: {
    label: 'Codex',
    hint: 'Add this to ~/.codex/config.toml.',
    setup: (address, key) => `[mcp_servers.orbis]\nurl = "${address}"\nhttp_headers = { Authorization = "Bearer ${key}" }`,
  },
  cursor: {
    label: 'Cursor',
    hint: 'Add this to ~/.cursor/mcp.json.',
    setup: (address, key) => json({ mcpServers: { orbis: { url: address, headers: { Authorization: `Bearer ${key}` } } } }),
  },
  other: {
    label: 'Another app',
    hint: 'Add an MCP server over HTTP with this address and header.',
    setup: (address, key) => `${address}\nAuthorization: Bearer ${key}`,
  },
} satisfies Record<string, AgentClient>;

export type AgentClientId = keyof typeof agentClients;
