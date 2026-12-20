import {
  invalidRisuContent,
  type AttachmentPackage,
  type ContentAttachment,
  type ContentTarget,
} from './risu-content.js';
import { compileContentAttachment, type CompiledContentAttachment } from './package-runtime.js';
import type { Resource, RunSnapshot } from './types.js';
import { assetGuidanceLoreId, excludedAssetGuidanceSet } from './bot-assets.js';
import { loreSelectionKey, projectLoreSelectionReceipt } from './lore-selection.js';
import { renderNativeOpeningTemplate } from './opening-template.js';
import { projectNativeRisuFields } from './risu-native-execution.js';

export type ResolvedPackage = CompiledContentAttachment & {
  selectedLore: Resource[];
  attachment: ContentAttachment;
  package: AttachmentPackage;
};
export function compiledPackages(snapshot: RunSnapshot, target: ContentTarget): ResolvedPackage[] {
  const profile = snapshot.profile;
  const selection = snapshot.loreSelection;
  const excludedGuidance = excludedAssetGuidanceSet(snapshot.settings);
  const personaAttachment = profile?.packageAttachments?.find((item) => item.role === 'persona');
  const personaPkg = personaAttachment
    ? profile?.packages?.find(
        (p) => p.id === personaAttachment.id && p.revision === personaAttachment.revision
      )
    : undefined;
  const userName = personaPkg?.title?.trim() || 'User';
  return (profile?.packageAttachments ?? []).flatMap((attachment) => {
    if (
      profile?.nativeWork &&
      profile.nativeWork.id === attachment.id &&
      profile.nativeWork.revision === attachment.revision
    ) {
      return [];
    }
    const stored = profile?.packages?.find(
      (p) => p.id === attachment.id && p.revision === attachment.revision
    );
    const projected = stored
      ? stored.nativeRisu
        ? projectNativeRisuFields(stored, attachment, snapshot.nativeRisuExecution)
        : {
            ...stored,
            ...(stored.body !== undefined
              ? { body: renderNativeOpeningTemplate(stored.body, { userName }) }
              : {}),
            lore: stored.lore.map((entry) => ({
              ...entry,
              text: renderNativeOpeningTemplate(entry.text, { userName }),
            })),
          }
      : undefined;
    if (!projected) throw invalidRisuContent('PACKAGE_SNAPSHOT_REVISION_MISSING', attachment.id);
    const pkg = excludedGuidance.size
      ? {
          ...projected,
          lore: projected.lore.filter(
            (entry) => !excludedGuidance.has(assetGuidanceLoreId(projected.id, entry.id))
          ),
        }
      : projected;
    const chosen = selection
      ? projectLoreSelectionReceipt(selection, loreSelectionKey(attachment))
      : undefined;
    const compiled = compileContentAttachment(pkg, attachment, {
      chatId: snapshot.chatId,
      ...(chosen ? { loreSelection: chosen } : {}),
    });
    const selectedLore = compiled.resources.filter(
      (resource) =>
        resource.sourceKind === 'lore' && chosen?.has(resource.risuSource?.entryId ?? '')
    );
    const dynamic = new Set(
      selectedLore
        .filter((resource) => target === 'main' && !resource.nativeRisuPosition)
        .map((resource) => resource.id)
    );
    const retainedNative = compiled.resources.filter(
      (resource) =>
        resource.nativeRisuPosition &&
        snapshot.loreContext?.entries.some(
          (entry) =>
            entry.retention === 'selection' &&
            entry.id === resource.id &&
            entry.revision === resource.revision &&
            entry.start === 0 &&
            entry.end === resource.text.length &&
            entry.text === resource.text
        )
    );
    const pinned = compiled.pinned.filter((resource) => !dynamic.has(resource.id));
    for (const resource of retainedNative)
      if (!pinned.some((item) => item.id === resource.id)) pinned.push(resource);
    return [
      {
        ...compiled,
        pinned,
        selectedLore,
        attachment: structuredClone(attachment),
        package: structuredClone(pkg),
      },
    ];
  });
}
export type ContentRoleContext = {
  pinned: Resource[];
};
export function packageContextFromCompiled(
  packages: readonly ResolvedPackage[]
): ContentRoleContext | undefined {
  if (!packages.length) return undefined;
  return {
    pinned: packages.flatMap((p) => p.pinned),
  };
}
export function packageSlots(
  snapshot: RunSnapshot,
  target: ContentTarget
): { bot: string; persona: string; lore: string; char?: string } {
  const packages = compiledPackages(snapshot, target);
  const body = (role: 'bot' | 'persona') =>
    packages
      .filter((p) => p.attachment.role === role)
      .flatMap((p) => p.pinned.filter((r) => r.sourceKind === role).map((r) => r.text))
      .join('\n\n');
  return {
    bot: body('bot'),
    persona: body('persona'),
    lore: packages
      .flatMap((p) =>
        p.pinned
          .filter((r) => r.sourceKind !== 'bot' && r.sourceKind !== 'persona')
          .map((r) => r.text)
      )
      .join('\n\n'),
    ...(packages.find((p) => p.attachment.role === 'bot')
      ? {
          char:
            packages.find((p) => p.attachment.role === 'bot')!.package.identity?.name ??
            packages.find((p) => p.attachment.role === 'bot')!.package.title,
        }
      : snapshot.profile?.nativeWork
        ? { char: snapshot.profile.nativeWork.title }
        : {}),
  };
}
