import { stripTypeScriptTypes } from 'node:module';
import { sha256Hex } from '../../core/sha256.js';
import {
  inferScriptLanguage,
  resolveScriptEntryId,
  type CompiledWorkScriptModule,
  type NativeWorkScriptModule,
  type NativeWorkScripts,
} from '../../core/work-script-types.js';

export type TranspileModuleSuccess = {
  ok: true;
  module: CompiledWorkScriptModule;
  hash: string;
};

export type TranspileModuleFailure = {
  ok: false;
  moduleId: string;
  code: 'SCRIPT_TS_SYNTAX_ERROR';
  message: string;
};

export type TranspileModuleResult = TranspileModuleSuccess | TranspileModuleFailure;

const MAX_CACHE_ENTRIES = 256;
const transpileCache = new Map<string, string>();

function setCached(key: string, js: string): void {
  if (transpileCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = transpileCache.keys().next().value;
    if (oldest !== undefined) transpileCache.delete(oldest);
  }
  transpileCache.set(key, js);
}

/**
 * Compiles a single Native Work script module into ES2023 JavaScript.
 * Pure JS modules pass through untouched; Erasable TypeScript modules are stripped
 * via Node 26's built-in `module.stripTypeScriptTypes(..., { mode: 'strip' })`.
 */
export function transpileWorkScriptModule(mod: NativeWorkScriptModule): TranspileModuleResult {
  const lang = inferScriptLanguage(mod.id, mod.language);
  const hash = sha256Hex(`${lang}\0${mod.id}\0${mod.source}`);
  if (lang === 'js') {
    return { ok: true, module: { id: mod.id, js: mod.source }, hash };
  }
  const cached = transpileCache.get(hash);
  if (cached !== undefined) {
    return { ok: true, module: { id: mod.id, js: cached }, hash };
  }
  try {
    const stripped = stripTypeScriptTypes(mod.source, { mode: 'strip' });
    setCached(hash, stripped);
    return { ok: true, module: { id: mod.id, js: stripped }, hash };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      moduleId: mod.id,
      code: 'SCRIPT_TS_SYNTAX_ERROR',
      message,
    };
  }
}

export type CompiledWorkScriptBundle = {
  digest: string;
  entry: string;
  modules: CompiledWorkScriptModule[];
};

export function compileNativeWorkScripts(
  scripts: NativeWorkScripts
):
  | { ok: true; bundle: CompiledWorkScriptBundle }
  | { ok: false; moduleId: string; code: 'SCRIPT_TS_SYNTAX_ERROR'; message: string } {
  const compiled: CompiledWorkScriptModule[] = [];
  const hashes: string[] = [];
  for (const mod of scripts.modules) {
    const res = transpileWorkScriptModule(mod);
    if (!res.ok) return res;
    compiled.push(res.module);
    hashes.push(`${mod.id}:${res.hash}`);
  }
  const entry = resolveScriptEntryId(scripts);
  const digest = sha256Hex(`${entry}\0${hashes.join('|')}`);
  return { ok: true, bundle: { digest, entry, modules: compiled } };
}
