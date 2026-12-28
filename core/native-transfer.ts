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
export const NATIVE_ARCHIVE_FORMAT = 'uimori-archive';
export const NATIVE_ARCHIVE_VERSION = 1;
export const NATIVE_TRANSFER_VERSION = 1;
export const NATIVE_TRANSFER_VERSION_V2 = 2;
export const NATIVE_TRANSFER_VERSION_V3 = 3;
export const NATIVE_TRANSFER_VERSION_V4 = 4;
export const NATIVE_TRANSFER_VERSION_V5 = 5;
export const NATIVE_TRANSFER_VERSION_V6 = 6;
export const NATIVE_TRANSFER_VERSION_V7 = 7;
export const NATIVE_TRANSFER_VERSION_V8 = 8;
export const NATIVE_TRANSFER_VERSION_V9 = 9;
export const NATIVE_TRANSFER_VERSION_V10 = 10;
export const NATIVE_TRANSFER_MIN_VERSION = NATIVE_TRANSFER_VERSION;
export const NATIVE_TRANSFER_MAX_VERSION = NATIVE_TRANSFER_VERSION_V10;
export const NATIVE_TRANSFER_SUPPORTED_VERSIONS = [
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
] as const;
export type NativeTransferVersion = (typeof NATIVE_TRANSFER_SUPPORTED_VERSIONS)[number];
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
  version: NativeTransferVersion;
  roots: NativeTransferRef[];
  contents: NativeTransferContent[];
  prompts: NativeTransferPrompt[];
  images: NativeTransferImage[];
  media?: NativeTransferMedia[];
};
export type NativeTransferSummary = NativeTransferReceipt['summary'];
export type NativeTransferEntry = Omit<NativeTransferReceipt['items'][number], 'id' | 'revision'>;
export type NativeTransferPrepare = {
  digest: string;
  summary: NativeTransferSummary;
  entries: NativeTransferEntry[];
  warnings: { code: string; key: string; message: string }[];
};
export type { NativeTransferReceipt } from '#contracts';
