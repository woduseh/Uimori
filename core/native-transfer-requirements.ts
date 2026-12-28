import type { ChatCopy } from './chat-backup.js';
import {
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
} from './content-model.js';
import { isNativePromptProgram } from './creative-preset.js';
import {
  NATIVE_TRANSFER_VERSION,
  NATIVE_TRANSFER_VERSION_V2,
  NATIVE_TRANSFER_VERSION_V3,
  NATIVE_TRANSFER_VERSION_V4,
  NATIVE_TRANSFER_VERSION_V5,
  NATIVE_TRANSFER_VERSION_V6,
  NATIVE_TRANSFER_VERSION_V7,
  NATIVE_TRANSFER_VERSION_V8,
  NATIVE_TRANSFER_VERSION_V9,
  NATIVE_TRANSFER_VERSION_V10,
  type NativeTransferContent,
  type NativeTransferPrompt,
  type NativeTransferVersion,
} from './native-transfer.js';
import {
  usesNativeWorkV4Fields,
  usesNativeWorkV5Fields,
  usesNativeWorkV6Fields,
  usesNativeWorkV7Fields,
  usesNativeWorkV9Fields,
  type NativeWork,
} from './native-work.js';

export type NativeTransferFeature =
  | 'native-work'
  | 'narrative-graph'
  | 'native-prompt'
  | 'work-v4-fields'
  | 'chat-work-controls'
  | 'work-v5-fields'
  | 'chat-native-visuals'
  | 'work-v6-fields'
  | 'package-media'
  | 'work-v7-fields'
  | 'native-persona-or-module'
  | 'work-v9-modules'
  | 'persona-note';

export type NativeWorkLegacyVersionContext = {
  migratedLegacyPlacementToStage?: boolean;
  hadNativeV7Field?: boolean;
};

export type TransferRequirements = {
  minimumVersion: NativeTransferVersion;
  features: NativeTransferFeature[];
};

/**
 * Single source of truth for computing the minimum `.uimori` transfer version required
 * by a validated `NativeWork`. Shared between export (`resource-bundle.ts`) and import
 * validation (`native-transfer-validation.ts`) so export/import version gates cannot drift.
 */
export function inspectNativeWorkTransferRequirements(
  work: NativeWork,
  legacy?: NativeWorkLegacyVersionContext
): TransferRequirements {
  let minimumVersion: NativeTransferVersion = NATIVE_TRANSFER_VERSION_V2;
  const features: NativeTransferFeature[] = ['native-work'];
  const bump = (version: NativeTransferVersion, feature: NativeTransferFeature) => {
    if (version > minimumVersion) minimumVersion = version;
    features.push(feature);
  };

  if (usesNativeWorkV4Fields(work)) {
    bump(NATIVE_TRANSFER_VERSION_V4, 'work-v4-fields');
  }
  if (usesNativeWorkV5Fields(work)) {
    bump(NATIVE_TRANSFER_VERSION_V5, 'work-v5-fields');
  }
  if (usesNativeWorkV6Fields(work)) {
    bump(NATIVE_TRANSFER_VERSION_V6, 'work-v6-fields');
  }
  const requiresV7 = legacy?.migratedLegacyPlacementToStage
    ? Boolean(legacy.hadNativeV7Field) ||
      (work.scripts !== undefined && work.scripts.modules.length > 0) ||
      work.openings.some((opening) => opening.hidden === true)
    : usesNativeWorkV7Fields(work);
  if (requiresV7) {
    bump(NATIVE_TRANSFER_VERSION_V7, 'work-v7-fields');
  }
  if (usesNativeWorkV9Fields(work)) {
    bump(NATIVE_TRANSFER_VERSION_V9, 'work-v9-modules');
  }

  return { minimumVersion, features };
}

/**
 * Computes the minimum `.uimori` / `.chat.uimori` transfer version required by a bundle
 * (contents, prompts, optional media array, and optional chat backup copies).
 */
export function inspectTransferRequirements(input: {
  contents: readonly Pick<NativeTransferContent, 'key' | 'source' | 'narrativeGraph'>[];
  prompts: readonly Pick<NativeTransferPrompt, 'source'>[];
  media?: readonly unknown[];
  chatCopies?: readonly ChatCopy[];
  workLegacyFlags?: ReadonlyMap<string, NativeWorkLegacyVersionContext>;
}): TransferRequirements {
  let minimumVersion: NativeTransferVersion = NATIVE_TRANSFER_VERSION;
  const features = new Set<NativeTransferFeature>();
  const bump = (version: NativeTransferVersion, feature: NativeTransferFeature) => {
    if (version > minimumVersion) minimumVersion = version;
    features.add(feature);
  };

  if (input.media !== undefined) {
    bump(NATIVE_TRANSFER_VERSION_V6, 'package-media');
  }

  for (const entry of input.contents) {
    if (isNativeWorkContent(entry.source)) {
      const workReq = inspectNativeWorkTransferRequirements(
        entry.source.work,
        input.workLegacyFlags?.get(entry.key)
      );
      if (workReq.minimumVersion > minimumVersion) minimumVersion = workReq.minimumVersion;
      for (const feature of workReq.features) features.add(feature);
    } else if (isNativePersonaContent(entry.source) || isNativeModuleContent(entry.source)) {
      bump(NATIVE_TRANSFER_VERSION_V8, 'native-persona-or-module');
      if (isNativePersonaContent(entry.source) && entry.source.persona.note) {
        bump(NATIVE_TRANSFER_VERSION_V10, 'persona-note');
      }
    }
    if (entry.narrativeGraph !== undefined) {
      bump(NATIVE_TRANSFER_VERSION_V2, 'narrative-graph');
    }
  }

  for (const entry of input.prompts) {
    if (isNativePromptProgram(entry.source.program)) {
      bump(NATIVE_TRANSFER_VERSION_V3, 'native-prompt');
    }
  }

  for (const copy of input.chatCopies ?? []) {
    const hasWorkControlsState = Boolean(
      copy.state.workSession ||
        copy.state.rootWorkControls ||
        copy.state.messages?.some((message) => message.workControls !== undefined)
    );
    if (hasWorkControlsState) {
      bump(NATIVE_TRANSFER_VERSION_V4, 'chat-work-controls');
    }
    const hasNativeVisualState = Boolean(
      copy.state.messages?.some((message) => message.nativeOpening?.visualPresetId !== undefined)
    );
    if (hasNativeVisualState) {
      bump(NATIVE_TRANSFER_VERSION_V5, 'chat-native-visuals');
    }
  }

  return {
    minimumVersion,
    features: [...features],
  };
}
