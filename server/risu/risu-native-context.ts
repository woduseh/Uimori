import { createHash } from 'node:crypto';
import { assetGuidancePhiId, excludedAssetGuidanceSet } from '../../core/bot-assets.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  projectVisibleLogicalHistory,
  visibleStoryHistory,
} from '../../core/narrative-visibility.js';
import { buildNativeVisualCatalog } from '../../core/native-visuals.js';
import { packageSlots } from '../../core/package-context.js';
import { packageIdentityFromProfile } from '../../core/package-identity.js';
import {
  effectiveRisuControls,
  nativeToggleVariables,
  risuPackageToggleControls,
} from '../../core/risu-effective-controls.js';
import type { RisuContent } from '../../core/risu-content.js';
import type { RisuContentSource } from '../../core/risu-native.js';
import {
  joinRisuModuleBackgrounds,
  nativeRisuAssetNameResolver,
  nativeRisuBackground,
  nativeRisuLore,
  nativeRisuModuleBackground,
  nativeRisuRegex,
  nativeRisuTriggers,
} from '../../core/risu-native.js';
import type { NativeRisuMessage } from '../../core/risu-native-execution.js';
import { resolveControlValues } from '../../core/risu-prompt.js';
import { sceneInContext } from '../../core/scene-context.js';
import { resolveTemplateVariableContext } from '../../core/template-variables.js';
import { resolveTokenizerProfile } from '../../core/tokenizer-profiles.js';
import type { RunSnapshot } from '../../core/types.js';
import type { RisuModule } from '../../third_party/risuai/cad8595a/types.js';
import { isNativeCreativeProgram, isNativePromptProgram } from '../../core/creative-preset.js';
import { resolveEffectiveMainPreset } from '../library/effective-main-preset.js';

export function indexRisuAssetUrls(
  entries: Iterable<{ pkg: Pick<RisuContent, 'images'>; native: RisuContentSource }>
) {
  const urls = new Map<string, string | null>();
  for (const { pkg, native } of entries) {
    const images = new Map(pkg.images?.map((image) => [image.id, image]));
    const assetNames = nativeRisuAssetNameResolver(native);
    for (const asset of native.assets) {
      const image = images.get(asset.imageId);
      if (!image || image.allowedUse === 'profile') continue;
      const url = `/api/package-image-blobs/${image.blobHash}`;
      for (const alias of assetNames(asset)) {
        const key = alias.trim().toLowerCase();
        if (!key) continue;
        const previous = urls.get(key);
        urls.set(key, previous === undefined || previous === url ? url : null);
      }
    }
  }
  return urls;
}

export function nativeRisuSessionKey(snapshot: RunSnapshot): string {
  const revisions = nativeRisuPackages(snapshot).map(({ attachment, native }) => [
    attachment,
    native.sourceHash,
  ]);
  return `native:${snapshot.chatId}:${createHash('sha256').update(JSON.stringify(revisions)).digest('hex')}`;
}

export function nativeRisuPackages(snapshot: RunSnapshot) {
  return (snapshot.profile?.packageAttachments ?? []).flatMap((attachment) => {
    const pkg = snapshot.profile?.packages?.find(
      (entry) => entry.id === attachment.id && entry.revision === attachment.revision
    );
    return pkg?.nativeRisu ? [{ attachment, pkg: pkg as RisuContent, native: pkg.nativeRisu }] : [];
  });
}

export function resolveRisuGreetingSelection(
  snapshot: RunSnapshot,
  card: Record<string, unknown> | undefined
): { fmIndex: number; activeGreeting?: string } {
  const firstMes = typeof card?.first_mes === 'string' ? card.first_mes : '';
  const alternateGreetings = Array.isArray(card?.alternate_greetings)
    ? card.alternate_greetings.map((entry) => (typeof entry === 'string' ? entry : ''))
    : [];
  const startId = snapshot.packageStart?.startId;
  if (typeof startId === 'string') {
    const match = /^start-(\d+)$/u.exec(startId);
    if (match) {
      const ordinal = Number(match[1]);
      if (Number.isSafeInteger(ordinal)) {
        const fmIndex = ordinal === 0 ? -1 : ordinal - 1;
        return {
          fmIndex,
          activeGreeting: fmIndex < 0 ? firstMes : (alternateGreetings[fmIndex] ?? ''),
        };
      }
    }
  }
  const opening = snapshot.logicalHistory
    ? projectVisibleLogicalHistory(snapshot, snapshot.logicalHistory).find(
        (entry) => entry.sourceKind === 'authored-start'
      )
    : undefined;
  if (opening) {
    if (opening.text === firstMes) {
      return { fmIndex: -1, activeGreeting: opening.text };
    }
    const altIdx = alternateGreetings.indexOf(opening.text);
    return {
      fmIndex: altIdx >= 0 ? altIdx : -1,
      activeGreeting: opening.text,
    };
  }
  return { fmIndex: -1 };
}

export function nativeRisuMessages(snapshot: RunSnapshot): NativeRisuMessage[] {
  return snapshot.logicalHistory
    ? projectVisibleLogicalHistory(snapshot, snapshot.logicalHistory)
        .filter((entry) => entry.sourceKind !== 'authored-start')
        .map((entry) => ({
          id: entry.id,
          role: entry.role === 'user' ? 'user' : 'char',
          data: entry.text,
        }))
    : visibleStoryHistory(snapshot)
        .filter(sceneInContext)
        .map((entry) => ({ role: 'char', data: entry.text }));
}

export function nativeRisuPromptContext(snapshot: RunSnapshot) {
  const identity = packageIdentityFromProfile(snapshot.profile!);
  const personas =
    snapshot.profile?.packageAttachments?.filter((entry) => entry.role === 'persona') ?? [];
  return {
    charName: identity.bot.name,
    userName: identity.user.name,
    persona: personas.length
      ? packageSlots(
          {
            ...snapshot,
            profile: { ...snapshot.profile!, packageAttachments: personas },
          },
          'main'
        ).persona
      : '',
    now: snapshot.executionClock ? Date.parse(snapshot.executionClock.iso) : 0,
  };
}

export function nativeRisuContext(snapshot: RunSnapshot) {
  const entries = nativeRisuPackages(snapshot);
  const bot = entries.find((entry) => entry.attachment.role === 'bot') ?? entries[0];
  const effectiveMain = resolveEffectiveMainPreset(snapshot);
  const effectiveProgram =
    effectiveMain?.program && !isNativePromptProgram(effectiveMain.program)
      ? effectiveMain.program
      : undefined;
  if (!bot && !effectiveProgram?.nativeRisuPreset) return undefined;
  const presetSource = effectiveProgram?.nativeRisuPreset?.preset;
  const presetRegex = presetSource?.regex ?? presetSource?.presetRegex;
  const presetAuthorNote = Array.isArray(presetSource?.promptTemplate)
    ? (presetSource.promptTemplate as Record<string, unknown>[]).find(
        (entry) =>
          entry.type === 'authornote' && typeof entry.defaultText === 'string' && entry.defaultText
      )?.defaultText
    : undefined;
  const natives = entries.map((entry) => entry.native);
  const effectiveTriggers = natives.flatMap(nativeRisuTriggers);
  let loreOffset = 0;
  const loreSources = entries.map((entry) => {
    const start = loreOffset;
    loreOffset += nativeRisuLore(entry.native).length;
    return { start, count: loreOffset - start, module: entry.native.module?.lorebook != null };
  });
  const botIndex = entries.indexOf(bot!);
  const base = bot?.native ?? {
    version: 1 as const,
    card: {},
    assets: [],
    sourceHash: createHash('sha256').update(JSON.stringify(presetSource)).digest('hex'),
  };
  const native: RisuContentSource = {
    ...structuredClone(base),
    module: {
      ...base.module,
      regex: [
        ...(Array.isArray(presetRegex) ? presetRegex : []),
        ...natives.flatMap(nativeRisuRegex),
      ],
      trigger: effectiveTriggers,
      lorebook: natives.flatMap(nativeRisuLore),
      backgroundEmbedding: joinRisuModuleBackgrounds(natives.map(nativeRisuModuleBackground)),
    },
    assets: natives.flatMap((entry) => entry.assets),
  };
  const extensions = native.card.extensions as Record<string, unknown> | undefined;
  native.card.extensions = {
    ...extensions,
    risuai: {
      ...(extensions?.risuai as Record<string, unknown> | undefined),
      backgroundHTML: natives.map(nativeRisuBackground).filter(Boolean).join('\n'),
    },
  };
  const disableAssets = !botAssetsEnabled(snapshot.settings);
  const isNativeMainPreset =
    effectiveMain?.program !== undefined && isNativeCreativeProgram(effectiveMain.program);
  const controls = effectiveProgram
    ? effectiveRisuControls(snapshot.profile!, effectiveProgram)
    : risuPackageToggleControls(
        snapshot.profile!,
        isNativeMainPreset ? effectiveMain.program : undefined
      );
  const toggleValues = (() => {
    const raw = effectiveMain?.values ?? {};
    if (!isNativeMainPreset) return raw;
    const risuControlIds = new Set(controls.map((control) => control.id));
    return Object.fromEntries(Object.entries(raw).filter(([key]) => risuControlIds.has(key)));
  })();
  const assetUrls: Record<string, string> = Object.create(null);
  const nativeWorkAssetUrls: Record<string, string> = Object.create(null);
  let hasNativeWorkAssets = false;
  if (!disableAssets) {
    for (const entry of entries) {
      const images = new Map(entry.pkg.images?.map((image) => [image.id, image]));
      const assetNames = nativeRisuAssetNameResolver(entry.native);
      for (const asset of entry.native.assets) {
        const image = images.get(asset.imageId);
        if (!image) continue;
        const url = `/api/package-image-blobs/${image.blobHash}`;
        for (const name of assetNames(asset)) assetUrls[name] = url;
      }
    }
    const nativeWork = snapshot.profile?.nativeWork;
    if (nativeWork) {
      const projectedUrls = snapshot.narrative?.storyUiAssetUrls;
      if (projectedUrls) {
        for (const [name, url] of Object.entries(projectedUrls)) {
          if (typeof url === 'string' && url && !(name in assetUrls)) {
            assetUrls[name] = url;
            nativeWorkAssetUrls[name] = url;
            hasNativeWorkAssets = true;
          }
        }
      } else {
        const catalog = buildNativeVisualCatalog({
          images: nativeWork.work.images,
          visuals: nativeWork.work.visuals,
          audience: 'reader',
          portraitImageId: nativeWork.work.portraitImageId,
          botAssetsEnabled: true,
        });
        for (const [name, url] of catalog.urlMap) {
          if (typeof url === 'string' && url && !(name in assetUrls)) {
            assetUrls[name] = url;
            nativeWorkAssetUrls[name] = url;
            hasNativeWorkAssets = true;
          }
        }
      }
    }
  }
  const mainModel = snapshot.profile?.models?.main;
  const templateBlocks = Array.isArray(presetSource?.promptTemplate)
    ? (presetSource.promptTemplate as Record<string, unknown>[])
    : [];
  const mainPrompt =
    typeof presetSource?.mainPrompt === 'string' && presetSource.mainPrompt
      ? presetSource.mainPrompt
      : ((templateBlocks.find(
          (entry) =>
            entry.type === 'plain' &&
            entry.type2 === 'main' &&
            typeof entry.text === 'string' &&
            entry.text
        )?.text as string | undefined) ?? '');
  const jailbreak =
    typeof presetSource?.jailbreak === 'string' && presetSource.jailbreak
      ? presetSource.jailbreak
      : ((templateBlocks.find(
          (entry) => entry.type === 'jailbreak' && typeof entry.text === 'string' && entry.text
        )?.text as string | undefined) ?? '');
  const modules = entries.flatMap((entry) =>
    entry.native.module ? [entry.native.module as unknown as RisuModule] : []
  );
  const greetingSelection = resolveRisuGreetingSelection(snapshot, base.card);
  return {
    native,
    modules,
    effectiveTriggers,
    loreSources: [
      ...(botIndex < 0 ? [] : [loreSources[botIndex]]),
      ...loreSources.filter((_, index) => index !== botIndex),
    ],
    ...nativeRisuPromptContext(snapshot),
    fmIndex: greetingSelection.fmIndex,
    ...(greetingSelection.activeGreeting !== undefined
      ? { activeGreeting: greetingSelection.activeGreeting }
      : {}),
    ...(mainModel
      ? {
          tokenizerProfile: resolveTokenizerProfile(mainModel),
          modelName: mainModel.modelId,
          maxContext: contextBudgetForModel(mainModel).inputTokenLimit,
        }
      : {}),
    mainPrompt,
    jailbreak,
    jailbreakToggle: presetSource?.jailbreakToggle === true || Boolean(jailbreak),
    globalVariables: nativeToggleVariables(controls, resolveControlValues(controls, toggleValues)),
    globalNote:
      !(bot && excludedAssetGuidanceSet(snapshot.settings).has(assetGuidancePhiId(bot.pkg.id))) &&
      typeof base.card.post_history_instructions === 'string'
        ? base.card.post_history_instructions
        : '',
    authorNote:
      snapshot.profile?.authorNote ||
      (typeof presetAuthorNote === 'string' ? presetAuthorNote : ''),
    chatAuthorNote: snapshot.profile?.authorNote ?? '',
    ...(typeof presetSource?.templateDefaultVariables === 'string'
      ? { templateDefaultVariables: presetSource.templateDefaultVariables }
      : {}),
    // Execution holds a full snapshot. Merging the pre-turn values would resurrect cleared keys.
    variables: {
      ...(snapshot.nativeRisuExecution?.variables ??
        resolveTemplateVariableContext(snapshot.profile).variables),
    },
    messages: nativeRisuMessages(snapshot),
    assetUrls,
    ...(hasNativeWorkAssets ? { nativeWorkAssetUrls } : {}),
    ...(disableAssets ? { disableAssets: true } : {}),
  };
}
