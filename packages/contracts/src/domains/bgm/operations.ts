import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';

const chatId = nonBlank(100);
const bgmProvider = z.enum(['jamendo', 'youtube']);
const bgmProviderMode = z.enum([
  'youtube-then-jamendo',
  'jamendo-then-youtube',
  'jamendo',
  'youtube',
]);
const bgmVocalMode = z.enum(['instrumental', 'any']);

export const bgmTrackSchema = z.strictObject({
  key: nonBlank(160),
  provider: bgmProvider,
  trackId: nonBlank(128),
  title: z.string().max(300),
  artist: z.string().max(200),
  durationSec: z.number().int().nonnegative().nullable(),
  thumbnailUrl: z.string().max(1000).nullable().optional(),
  externalUrl: z.string().max(1000),
  tags: z.array(z.string().max(64)).max(20).optional(),
  licenseUrl: z.string().max(1000).nullable().optional(),
});

export const bgmBlockedTrackSchema = z.strictObject({
  key: nonBlank(160),
  provider: bgmProvider,
  trackId: nonBlank(128),
  title: z.string().max(300),
  artist: z.string().max(200),
  blockedAt: z.string(),
});

export const bgmCredentialStatusSchema = z.strictObject({
  configured: z.boolean(),
  revision: z.int().nonnegative(),
});

export const bgmSettingsViewSchema = z.strictObject({
  revision: z.int().nonnegative(),
  enabled: z.boolean(),
  providerMode: bgmProviderMode,
  preferWorkBgm: z.boolean(),
  vocalMode: bgmVocalMode,
  minTurnsBetweenAutoChanges: z.int().min(0).max(10),
  blockedTracks: z.array(bgmBlockedTrackSchema),
  credentials: z.strictObject({
    jamendo: bgmCredentialStatusSchema,
    youtube: bgmCredentialStatusSchema,
  }),
});

export const updateBgmSettingsInput = z.strictObject({
  expectedRevision: z.int().nonnegative().optional(),
  enabled: z.boolean().optional(),
  providerMode: bgmProviderMode.optional(),
  preferWorkBgm: z.boolean().optional(),
  vocalMode: bgmVocalMode.optional(),
  minTurnsBetweenAutoChanges: z.int().min(0).max(10).optional(),
});
export type UpdateBgmSettings = z.infer<typeof updateBgmSettingsInput>;

export const saveBgmCredentialInput = z.strictObject({
  provider: bgmProvider,
  expectedRevision: z.int().nonnegative().optional(),
  apiKey: z.string().max(4096).nullable(),
});
export type SaveBgmCredential = z.infer<typeof saveBgmCredentialInput>;

export const saveBgmCredentialOutput = z.strictObject({
  provider: bgmProvider,
  configured: z.boolean(),
  revision: z.int().nonnegative(),
});

export const blockBgmTrackInput = z.strictObject({
  provider: bgmProvider,
  trackId: nonBlank(128),
  title: z.string().max(300).optional(),
  artist: z.string().max(200).optional(),
});
export type BlockBgmTrack = z.infer<typeof blockBgmTrackInput>;

export const unblockBgmTrackInput = z.strictObject({
  provider: bgmProvider,
  trackId: nonBlank(128),
});
export type UnblockBgmTrack = z.infer<typeof unblockBgmTrackInput>;

export const chatBgmStateSchema = z.strictObject({
  chatId: z.string(),
  revision: z.int().nonnegative(),
  status: z.enum(['idle', 'selecting', 'playing', 'silent', 'error']),
  enabled: z.boolean().nullable(),
  providerOverride: bgmProviderMode.nullable(),
  locked: z.boolean(),
  sourceId: z.string().nullable(),
  turnsSinceChange: z.int().nonnegative(),
  currentTrack: bgmTrackSchema.nullable(),
  candidates: z.array(bgmTrackSchema),
  mood: z.string().nullable(),
  reason: z.string().nullable(),
  error: z.string().nullable(),
  updatedAt: z.string(),
});

export const chatBgmRefInput = z.strictObject({ chatId });

export const updateChatBgmStateInput = z.strictObject({
  chatId,
  expectedRevision: revision.optional(),
  enabled: z.boolean().nullable().optional(),
  providerOverride: bgmProviderMode.nullable().optional(),
  locked: z.boolean().optional(),
  currentTrackKey: nonBlank(160).nullable().optional(),
  clearTrack: z.boolean().optional(),
});
export type UpdateChatBgmState = z.infer<typeof updateChatBgmStateInput>;

export const selectChatBgmInput = z.strictObject({
  chatId,
  force: z.boolean().optional(),
  providerMode: bgmProviderMode.optional(),
});
export type SelectChatBgm = z.infer<typeof selectChatBgmInput>;

export const advanceChatBgmInput = z.strictObject({
  chatId,
  blockCurrent: z.boolean().optional(),
});
export type AdvanceChatBgm = z.infer<typeof advanceChatBgmInput>;

export const bgmOperations = {
  readSettings: defineOperation('bgm.readSettings', z.strictObject({}), bgmSettingsViewSchema),
  updateSettings: defineOperation(
    'bgm.updateSettings',
    updateBgmSettingsInput,
    bgmSettingsViewSchema
  ),
  saveCredential: defineOperation(
    'bgm.saveCredential',
    saveBgmCredentialInput,
    saveBgmCredentialOutput
  ),
  blockTrack: defineOperation('bgm.blockTrack', blockBgmTrackInput, bgmSettingsViewSchema),
  unblockTrack: defineOperation('bgm.unblockTrack', unblockBgmTrackInput, bgmSettingsViewSchema),
  readChatState: defineOperation('bgm.readChatState', chatBgmRefInput, chatBgmStateSchema),
  updateChatState: defineOperation(
    'bgm.updateChatState',
    updateChatBgmStateInput,
    chatBgmStateSchema
  ),
  selectChatBgm: defineOperation('bgm.selectChatBgm', selectChatBgmInput, chatBgmStateSchema),
  advanceChatBgm: defineOperation('bgm.advanceChatBgm', advanceChatBgmInput, chatBgmStateSchema),
};
