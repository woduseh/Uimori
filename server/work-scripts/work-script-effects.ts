import type { WorkScriptBootstrapEnvelope } from '../../core/quickjs-work-engine.js';
import type { WorkScriptUiEffect } from '../../core/work-script-types.js';

function sanitizeUiEffects(rawEffects: unknown): WorkScriptUiEffect[] {
  if (!Array.isArray(rawEffects)) return [];
  const out: WorkScriptUiEffect[] = [];
  for (const item of rawEffects.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const eff = item as Record<string, unknown>;
    switch (eff.type) {
      case 'playSfx':
        if (typeof eff.track === 'string' && eff.track.trim()) {
          out.push({ type: 'playSfx', track: eff.track.trim().slice(0, 120) });
        }
        break;
      case 'playBgm':
        if (eff.track === null || typeof eff.track === 'string') {
          const track =
            typeof eff.track === 'string' ? eff.track.trim().slice(0, 120) || null : null;
          out.push({
            type: 'playBgm',
            track,
            ...(eff.persist === false ? { persist: false } : {}),
          });
        }
        break;
      case 'openDock':
      case 'toggleDock':
        if (typeof eff.tag === 'string' && eff.tag.trim()) {
          out.push({ type: eff.type, tag: eff.tag.trim().slice(0, 40) });
        }
        break;
      case 'closeDock':
        out.push({
          type: 'closeDock',
          ...(typeof eff.tag === 'string' && eff.tag.trim()
            ? { tag: eff.tag.trim().slice(0, 40) }
            : {}),
        });
        break;
      case 'openModal':
        if (typeof eff.modalId === 'string' && eff.modalId.trim()) {
          out.push({ type: 'openModal', modalId: eff.modalId.trim().slice(0, 80) });
        }
        break;
      case 'closeModal':
        out.push({
          type: 'closeModal',
          ...(typeof eff.modalId === 'string' && eff.modalId.trim()
            ? { modalId: eff.modalId.trim().slice(0, 80) }
            : {}),
        });
        break;
      case 'switchTab':
        if (typeof eff.tabId === 'string' && eff.tabId.trim()) {
          out.push({
            type: 'switchTab',
            tabId: eff.tabId.trim().slice(0, 80),
            ...(typeof eff.group === 'string' && eff.group.trim()
              ? { group: eff.group.trim().slice(0, 80) }
              : {}),
          });
        }
        break;
      case 'openPanel':
        if (eff.panel === 'directing' || eff.panel === 'controls' || eff.panel === 'narrative') {
          out.push({ type: 'openPanel', panel: eff.panel });
        }
        break;
      case 'prefillComposer':
        if (typeof eff.text === 'string' && eff.text.trim()) {
          out.push({
            type: 'prefillComposer',
            text: eff.text.slice(0, 4_000),
            mode: eff.mode === 'insert' ? 'insert' : 'replace',
          });
        }
        break;
      case 'notify':
        if (typeof eff.message === 'string' && eff.message.trim()) {
          out.push({ type: 'notify', message: eff.message.trim().slice(0, 400) });
        }
        break;
    }
  }
  return out;
}

export function mergeEnvelopeMutations(
  envelope: WorkScriptBootstrapEnvelope,
  baseState: Record<string, unknown>
): {
  nextState: Record<string, unknown>;
  controlOps: { type: 'setControl' | 'toggleControl'; fieldId: string; value?: unknown }[];
  outfitOps: { entity: string; outfit: string | null }[];
  openingOp: WorkScriptBootstrapEnvelope['openingOp'];
  uiEffects: WorkScriptUiEffect[];
  notice?: string;
} {
  const nextState: Record<string, unknown> =
    envelope.finalState &&
    typeof envelope.finalState === 'object' &&
    !Array.isArray(envelope.finalState)
      ? structuredClone(envelope.finalState)
      : structuredClone(baseState);
  const controlOps = [...(envelope.controlOps ?? [])];
  const outfitOps = [...(envelope.outfitOps ?? [])];
  let openingOp = envelope.openingOp ?? null;
  const uiEffects = sanitizeUiEffects(envelope.uiEffects);
  let notice: string | undefined;

  const ret = envelope.returnValue;
  if (ret && typeof ret === 'object' && !Array.isArray(ret)) {
    const r = ret as Record<string, unknown>;
    if (r.state && typeof r.state === 'object' && !Array.isArray(r.state)) {
      for (const [k, v] of Object.entries(r.state as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (v === undefined || v === null) delete nextState[k];
        else nextState[k] = structuredClone(v);
      }
    }
    if (Array.isArray(envelope.returnDeletedStateKeys)) {
      for (const k of envelope.returnDeletedStateKeys) {
        if (typeof k !== 'string') continue;
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        delete nextState[k];
      }
    }
    if (r.controls && typeof r.controls === 'object' && !Array.isArray(r.controls)) {
      for (const [fieldId, val] of Object.entries(r.controls as Record<string, unknown>)) {
        controlOps.push({ type: 'setControl', fieldId, value: val });
      }
    }
    if (r.bgm !== undefined) {
      const bgm =
        r.bgm === null || String(r.bgm).trim() === '' ? null : String(r.bgm).trim().slice(0, 120);
      if (bgm === null) delete nextState.bgm;
      else nextState.bgm = bgm;
      uiEffects.push({ type: 'playBgm', track: bgm, persist: true });
    }
    if (typeof r.sfx === 'string' && r.sfx.trim()) {
      uiEffects.push({ type: 'playSfx', track: r.sfx.trim().slice(0, 120) });
    } else if (Array.isArray(r.sfx)) {
      for (const s of r.sfx.slice(0, 8)) {
        if (typeof s === 'string' && s.trim()) {
          uiEffects.push({ type: 'playSfx', track: s.trim().slice(0, 120) });
        }
      }
    }
    if (typeof r.notice === 'string' && r.notice.trim()) {
      notice = r.notice.trim().slice(0, 400);
    }
    if ('openingId' in r && (r.openingId === null || typeof r.openingId === 'string')) {
      openingOp = {
        type: 'selectOpening',
        openingId:
          typeof r.openingId === 'string' ? r.openingId.trim().slice(0, 120) || null : null,
      };
    }
    if (Array.isArray(r.uiEffects)) {
      uiEffects.push(...sanitizeUiEffects(r.uiEffects));
    }
  }

  for (const eff of uiEffects) {
    if (eff.type === 'notify' && !notice) notice = eff.message;
  }

  return {
    nextState,
    controlOps,
    outfitOps,
    openingOp,
    uiEffects,
    ...(notice ? { notice } : {}),
  };
}
