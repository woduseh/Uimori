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

const DEFAULTS: AgentPermissions = { helperConfirmPaidGeneration: false, mcpAllowDelete: false };
const names = Object.keys(DEFAULTS) as (keyof AgentPermissions)[];
const key = (name: keyof AgentPermissions) => `agent-permission:${name}`;
const formerWorkspaceFields = ['helperConfirmPaidGeneration', 'mcpAllowDelete'] as const;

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

export function moveAgentPermissionsOutOfPromptWorkspace(db: DatabaseSync): void {
  const stored = formerWorkspaceFields
    .map((name) => `json_type(body,'$.${name}') IS NOT NULL`)
    .join(' OR ');
  if (!db.prepare(`SELECT 1 FROM prompt_workspace WHERE id=1 AND (${stored})`).get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const keep = db.prepare(
      `INSERT OR IGNORE INTO app_metadata(key,value)
       SELECT ?,json_type(body,?) FROM prompt_workspace
       WHERE id=1 AND json_type(body,?) IN ('true','false')`
    );
    for (const name of formerWorkspaceFields) keep.run(key(name), `$.${name}`, `$.${name}`);
    db.exec(
      `UPDATE prompt_workspace SET body=json_remove(body,${formerWorkspaceFields.map((name) => `'$.${name}'`).join(',')}) WHERE id=1`
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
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
