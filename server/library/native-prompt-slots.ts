import { promptCacheIsolateDynamicLoreEnabled } from '../../core/chat-settings.js';
import { dynamicPinnedLoreIds } from '../../core/dynamic-cbs.js';
import {
  serializeRisuContextSource,
  serializeRisuLoreSources,
} from '../../core/risu-context-source.js';
import { buildMainInput, pinnedSlotSources, type MainInput } from '../../core/provider.js';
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
  return [
    work.premiseMd.trim(),
    work.worldMd.trim(),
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
  const slots: Record<string, string> = {
    description,
    persona: body('persona'),
    lorebook: serializeRisuLoreSources(staticLore),
    authorNote: snapshot.profile?.authorNote ?? '',
    postEverything,
  };
  return slots;
}
