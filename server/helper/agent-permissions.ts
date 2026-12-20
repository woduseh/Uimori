import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { promptEndpoints } from '#contracts';
import {
  type AgentPermissions,
  promptOperations,
  type UpdateAgentPermissions,
} from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { MCP_ROUTE } from '../network-policy.js';
import type { Store } from '../store.js';
import { readMcpAuditLog } from './mcp-audit.js';

const DEFAULTS: AgentPermissions = {
  helperConfirmPaidGeneration: false,
  mcpAllowDelete: false,
  mcpAllowPaidGeneration: false,
};
const names = Object.keys(DEFAULTS) as (keyof AgentPermissions)[];
const key = (name: keyof AgentPermissions) => `agent-permission:${name}`;

function agentPermission(db: DatabaseSync, name: keyof AgentPermissions): boolean {
  const value = db.prepare('SELECT value FROM app_metadata WHERE key=?').get(key(name))?.value;
  return value === 'true' ? true : value === 'false' ? false : DEFAULTS[name];
}

export function agentPermissions(db: DatabaseSync): AgentPermissions {
  return Object.fromEntries(
    names.map((name) => [name, agentPermission(db, name)])
  ) as AgentPermissions;
}

export function mcpDeleteAllowed(store: Store): boolean {
  return agentPermission(store.db, 'mcpAllowDelete');
}

export function mcpPaidGenerationAllowed(store: Store): boolean {
  return agentPermission(store.db, 'mcpAllowPaidGeneration');
}

export function updateAgentPermissions(
  store: Store,
  input: UpdateAgentPermissions
): AgentPermissions {
  return store.transaction(() => {
    const save = store.db.prepare(
      'INSERT INTO app_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    );
    for (const name of names)
      if (input[name] !== undefined) save.run(key(name), String(input[name]));
    store.invalidated('agent-permissions');
    return agentPermissions(store.db);
  });
}

export function agentPermissionRoutes(app: FastifyInstance, store: Store, mcpEnabled = false) {
  registerEndpoint(
    app,
    promptEndpoints.readAgentPermissions,
    promptOperations.readAgentPermissions,
    () => agentPermissions(store.db)
  );
  registerEndpoint(
    app,
    promptEndpoints.updateAgentPermissions,
    promptOperations.updateAgentPermissions,
    (input) => updateAgentPermissions(store, input)
  );
  registerEndpoint(app, promptEndpoints.readMcpStatus, promptOperations.readMcpStatus, () => ({
    enabled: mcpEnabled,
    endpoint: MCP_ROUTE,
    recentCalls: readMcpAuditLog(30),
  }));
}
