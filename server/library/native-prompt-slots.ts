import { assetGuidancePhiId, excludedAssetGuidanceSet } from '../../core/bot-assets.js';
import { promptCacheIsolateDynamicLoreEnabled } from '../../core/chat-settings.js';
import { dynamicPinnedLoreIds } from '../../core/dynamic-cbs.js';
import {
  serializeRisuContextSource,
  serializeRisuLoreSources,
} from '../../core/risu-context-source.js';
import { buildMainInput, pinnedSlotSources, type MainInput } from '../../core/writer-tools.js';
import { compiledPackages, type ResolvedPackage } from '../../core/package-context.js';
import type { RunSnapshot } from '../../core/types.js';
import { packageIdentityFromProfile } from '../../core/package-identity.js';
import { nativeExampleMessages } from '../../core/risu-native-messages.js';
import { nativeRisuFieldKey } from '../../core/risu-native-execution.js';

export function nativeCharacterExamples(
  snapshot: RunSnapshot,
  packages: readonly ResolvedPackage[] = compiledPackages(snapshot, 'main')
) {
  const bot = packages.find((entry) => entry.attachment.role === 'bot');
  if (!bot) return undefined;
  const identity = snapshot.profile ? packageIdentityFromProfile(snapshot.profile) : undefined;
  const names = { char: identity?.bot.name ?? '', user: identity?.user.name ?? '' };
  const text = String(bot.package.nativeRisu?.card.mes_example ?? '');
  const messages = nativeExampleMessages(text, names.char, names.user).map((message, index) => ({
    ...message,
    text:
      snapshot.nativeRisuExecution?.fields[nativeRisuFieldKey(bot.attachment)]?.[
        `example:${index}`
      ] ?? message.text,
  }));
  if (!messages.length) return undefined;
  return {
    source: {
      sourceRole: 'bot' as const,
      sourceName: identity?.bot.name ?? bot.package.identity?.name ?? bot.package.title,
      contentId: bot.attachment.id,
      revision: bot.attachment.revision,
      field: 'mes_example',
    },
    names,
    messages,
  };
}

export function nativeWorkDescriptionSlot(snapshot: RunSnapshot): string {
  const nativeWork = snapshot.profile?.nativeWork;
  if (!nativeWork) return '';
  const work = nativeWork.work;
  const publicCanonDocs = (work.documents ?? []).filter(
    (doc) =>
      doc.mode === 'canon' &&
      (!doc.visibility || doc.visibility.kind === 'public') &&
      doc.textMd.trim().length > 0
  );
  const publicCanonDocsMd =
    publicCanonDocs.length > 0
      ? `## 참고 문서\n\n${publicCanonDocs
          .map((doc) => `### ${doc.title}\n${doc.textMd.trim()}`)
          .join('\n\n')}`
      : '';
  return [
    work.premiseMd.trim(),
    work.worldMd.trim(),
    publicCanonDocsMd,
    snapshot.narrative?.canonEntityIndexMd.trim() ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function nativePromptSlots(
  snapshot: RunSnapshot,
  input: MainInput = buildMainInput(snapshot),
  options: { includeNarrativeSlots?: boolean } = {}
): Record<string, string> {
  const includeNarrativeSlots = options.includeNarrativeSlots !== false;
  const body = (slot: string) =>
    pinnedSlotSources(input, slot).map(serializeRisuContextSource).filter(Boolean).join('\n\n');
  const dynamicIds = promptCacheIsolateDynamicLoreEnabled(snapshot.settings)
    ? dynamicPinnedLoreIds(snapshot)
    : undefined;
  const staticLore = dynamicIds?.size
    ? pinnedSlotSources(input, 'lore').filter((item) => !dynamicIds.has(item.id))
    : pinnedSlotSources(input, 'lore');
  let description = body('bot');
  if (includeNarrativeSlots && !description.trim()) {
    description = nativeWorkDescriptionSlot(snapshot);
  }
  const postEverything = includeNarrativeSlots
    ? (snapshot.narrative?.turnFrameMd.trim() ?? '')
    : '';
  const botAttachment = snapshot.profile?.packageAttachments?.find((item) => item.role === 'bot');
  const botPkg = botAttachment
    ? snapshot.profile?.packages?.find(
        (item) => item.id === botAttachment.id && item.revision === botAttachment.revision
      )
    : undefined;
  const excludePhi = botPkg
    ? excludedAssetGuidanceSet(snapshot.settings).has(assetGuidancePhiId(botPkg.id))
    : false;
  const rawPhi =
    !excludePhi && typeof botPkg?.nativeRisu?.card.post_history_instructions === 'string'
      ? botPkg.nativeRisu.card.post_history_instructions.replace(/\{\{original\}\}/giu, '')
      : '';
  const globalNote =
    (botAttachment
      ? snapshot.nativeRisuExecution?.fields[nativeRisuFieldKey(botAttachment)]?.globalNote
      : undefined) ?? rawPhi;
  const slots: Record<string, string> = {
    description,
    persona: body('persona'),
    lorebook: serializeRisuLoreSources(staticLore),
    globalNote,
    authorNote: snapshot.profile?.authorNote ?? '',
    postEverything,
  };
  return slots;
}
