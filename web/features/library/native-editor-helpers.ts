import type { NativeVisualDefinition } from '../../../core/native-work.js';

export function cleanVisualsRecord(
  visuals: NativeVisualDefinition | undefined
): NativeVisualDefinition | undefined {
  if (!visuals) return undefined;
  const out: NativeVisualDefinition = {};
  if (visuals.guideMd && visuals.guideMd.trim().length > 0) out.guideMd = visuals.guideMd;
  if (visuals.defaultDensity) out.defaultDensity = visuals.defaultDensity;
  if (visuals.assets && Object.keys(visuals.assets).length > 0) out.assets = visuals.assets;
  if (visuals.expressionAliases && Object.keys(visuals.expressionAliases).length > 0) {
    out.expressionAliases = visuals.expressionAliases;
  }
  if (visuals.presets && Object.keys(visuals.presets).length > 0) out.presets = visuals.presets;
  if (visuals.variants && visuals.variants.length > 0) out.variants = visuals.variants;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function nextDocumentId(existing: readonly { readonly id: string }[]): string {
  const taken = new Set(existing.map((doc) => doc.id));
  let index = existing.length + 1;
  while (taken.has(`doc_${index}`)) index++;
  return `doc_${index}`;
}

export function withOptionalTextField<T extends Partial<Record<K, string>>, K extends keyof T>(
  record: T,
  key: K,
  value: string
): T {
  const next = { ...record };
  if (value.length > 0) {
    (next as Record<K, string | undefined>)[key] = value;
  } else {
    delete next[key];
  }
  return next;
}
