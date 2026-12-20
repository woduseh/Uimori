import type { NativeTransferReceipt } from '#contracts';
import type {
  LegacyRisuContent,
  NativeModuleContent,
  NativePersonaContent,
  NativeWorkContent,
} from './content-model.js';
import type { PortableNarrativeGraph } from './narrative-entities.js';
import type { PromptPreset, SavedPromptCombination } from './product.js';
import type { PackageImage } from './package-images.js';
import type { PackageMediaKind, PackageMediaMime } from './package-media.js';

export const NATIVE_TRANSFER_FORMAT = 'uimori-native-transfer';
export const NATIVE_TRANSFER_VERSION = 1;
export const NATIVE_TRANSFER_VERSION_V2 = 2;
export const NATIVE_TRANSFER_VERSION_V3 = 3;
export const NATIVE_TRANSFER_VERSION_V4 = 4;
export const NATIVE_TRANSFER_VERSION_V5 = 5;
export const NATIVE_TRANSFER_VERSION_V6 = 6;
export const NATIVE_TRANSFER_VERSION_V7 = 7;
export const NATIVE_TRANSFER_VERSION_V8 = 8;
export { NATIVE_TRANSFER_MAX_BYTES } from '#contracts';
export type NativeTransferKind = 'content' | 'prompt-preset';
export type NativeTransferRef = { kind: NativeTransferKind; key: string };
export type NativeTransferOrigin = {
  format: typeof NATIVE_TRANSFER_FORMAT;
  digest: string;
  entryKey: string;
  sourceId: string;
  sourceRevision: number;
};
export type NativeTransferContent = {
  key: string;
  source:
    | Omit<LegacyRisuContent, 'coverImage' | 'hasPackage'>
    | Omit<NativeWorkContent, 'coverImage' | 'hasPackage'>
    | Omit<NativePersonaContent, 'coverImage' | 'hasPackage'>
    | Omit<NativeModuleContent, 'coverImage' | 'hasPackage'>;
  modules: string[];
  origin?: NativeTransferOrigin;
  narrativeGraph?: PortableNarrativeGraph;
};
export type NativeTransferPrompt = {
  key: string;
  source: PromptPreset;
  combinations: SavedPromptCombination[];
  origin?: NativeTransferOrigin;
};
export type NativeTransferImage = {
  id: string;
  revision: 1;
  hash: string;
  mime: PackageImage['mime'];
  base64: string;
};
export type NativeTransferMedia = {
  id: string;
  revision: 1;
  hash: string;
  kind: PackageMediaKind;
  mime: PackageMediaMime;
  base64: string;
};
export type NativeTransferFile = {
  format: typeof NATIVE_TRANSFER_FORMAT;
  version:
    | typeof NATIVE_TRANSFER_VERSION
    | typeof NATIVE_TRANSFER_VERSION_V2
    | typeof NATIVE_TRANSFER_VERSION_V3
    | typeof NATIVE_TRANSFER_VERSION_V4
    | typeof NATIVE_TRANSFER_VERSION_V5
    | typeof NATIVE_TRANSFER_VERSION_V6
    | typeof NATIVE_TRANSFER_VERSION_V7
    | typeof NATIVE_TRANSFER_VERSION_V8;
  roots: NativeTransferRef[];
  contents: NativeTransferContent[];
  prompts: NativeTransferPrompt[];
  images: NativeTransferImage[];
  media?: NativeTransferMedia[];
};
export type NativeTransferSummary = NativeTransferReceipt['summary'];
export type NativeTransferEntry = Omit<NativeTransferReceipt['items'][number], 'id' | 'revision'>;
export type NativeTransferModelRequirement = {
  key: string;
  promptKey: string;
  promptTitle: string;
  agentId: string;
  agentTitle: string;
  sourceModelId: string;
};
export type NativeTransferPrepare = {
  digest: string;
  summary: NativeTransferSummary;
  entries: NativeTransferEntry[];
  modelRequirements: NativeTransferModelRequirement[];
  warnings: { code: string; key: string; message: string }[];
};
export type { NativeTransferReceipt } from '#contracts';
