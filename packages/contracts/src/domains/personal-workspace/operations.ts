import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';
import { BOOKMARK_NOTE_MAX_CHARS, BOOKMARK_TITLE_MAX_CHARS } from './bookmark-limits.js';
import { USAGE_KINDS } from './usage-kinds.js';
import {
  INPUT_STYLE_EXAMPLES_MAX_CHARS,
  INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS,
  INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS,
} from '../reader/limits.js';

const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine((date) => {
    const time = Date.parse(`${date}T00:00:00.000Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
  }, 'Invalid calendar date');
const ianaTimeZone = z
  .string()
  .min(1)
  .max(80)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Invalid IANA time zone');

const usageRange = {
  from: calendarDate,
  to: calendarDate,
  timeZone: ianaTimeZone.optional(),
};
const ordered = (range: { from: string; to: string }) => range.from <= range.to;
const orderMessage = { message: 'Usage start date is after the end date', path: ['to'] };

export const usagePeriod = z.strictObject(usageRange).refine(ordered, orderMessage);
export type UsagePeriod = z.infer<typeof usagePeriod>;
export const readabilityPreference = z.strictObject({
  emphasis: z.enum(['off', 'subtle', 'strong']),
  dialogueBreaks: z.boolean(),
  thoughtBreaks: z.boolean(),
  lineHeight: z.union([z.literal(1.6), z.literal(1.9), z.literal(2.2)]).nullable(),
  paragraphSpacing: z
    .union([z.literal(0.5), z.literal(1), z.literal(1.5), z.literal(2)])
    .nullable(),
  quoteRoles: z.strictObject({
    double: z.enum(['dialogue', 'thought', 'quote', 'off']),
    curlyDouble: z.enum(['dialogue', 'thought', 'quote', 'off']),
    single: z.enum(['dialogue', 'thought', 'quote', 'off']),
    curlySingle: z.enum(['dialogue', 'thought', 'quote', 'off']),
    corner: z.enum(['dialogue', 'thought', 'quote', 'off']),
    doubleCorner: z.enum(['dialogue', 'thought', 'quote', 'off']),
  }),
});
export type ReadabilityPreference = z.infer<typeof readabilityPreference>;

export const INPUT_SUGGESTION_MODEL_SOURCES = ['follow-main', 'custom'] as const;
export type InputSuggestionModelSource = (typeof INPUT_SUGGESTION_MODEL_SOURCES)[number];
export const INPUT_SUGGESTION_EFFORTS = ['low', 'preset', 'high'] as const;
export type InputSuggestionEffort = (typeof INPUT_SUGGESTION_EFFORTS)[number];
export const INPUT_SUGGESTION_VOICE_SCOPES = ['workspace', 'work', 'pinned', 'off'] as const;
export type InputSuggestionVoiceScope = (typeof INPUT_SUGGESTION_VOICE_SCOPES)[number];

const suggestionExamples = z
  .array(nonBlank(INPUT_STYLE_EXAMPLES_MAX_CHARS))
  .refine((items) => items.join('').length <= INPUT_STYLE_EXAMPLES_MAX_CHARS);

const suggestionTimeoutSeconds = z
  .number()
  .int()
  .min(INPUT_SUGGESTION_MIN_TIMEOUT_SECONDS)
  .max(INPUT_SUGGESTION_MAX_TIMEOUT_SECONDS)
  .nullable();

const suggestionFields = {
  mode: z.enum(['off', 'manual', 'auto']),
  modelSource: z.enum(INPUT_SUGGESTION_MODEL_SOURCES),
  model: z.strictObject({ id: nonBlank(100) }).nullable(),
  effort: z.enum(INPUT_SUGGESTION_EFFORTS),
  voiceScope: z.enum(INPUT_SUGGESTION_VOICE_SCOPES),
  timeoutSeconds: suggestionTimeoutSeconds,
  examples: suggestionExamples,
};
export const inputSuggestionSettings = z.strictObject({ revision, ...suggestionFields });
export type InputSuggestionSettings = z.infer<typeof inputSuggestionSettings>;
const updateInputSuggestionSettings = z.strictObject({
  expectedRevision: revision.optional(),
  mode: z.enum(['off', 'manual', 'auto']),
  modelSource: z.enum(INPUT_SUGGESTION_MODEL_SOURCES).optional(),
  model: z.strictObject({ id: nonBlank(100) }).nullable(),
  effort: z.enum(INPUT_SUGGESTION_EFFORTS).optional(),
  voiceScope: z.enum(INPUT_SUGGESTION_VOICE_SCOPES).optional(),
  timeoutSeconds: suggestionTimeoutSeconds.optional(),
  examples: suggestionExamples,
});
export type UpdateInputSuggestionSettings = z.infer<typeof updateInputSuggestionSettings>;
export const inputSuggestionStats = z.strictObject({
  shown: revision,
  sent: revision,
  edited: revision,
  dismissed: revision,
  discarded: revision,
});
export type InputSuggestionStats = z.infer<typeof inputSuggestionStats>;

const userPreferencesFields = {
  readability: readabilityPreference.optional(),
  readingLanguage: z.enum(['translation', 'original']).optional(),
  responseDisplay: z.enum(['stream', 'complete']).optional(),
  illustrationsCollapsed: z.boolean().optional(),
  visualDensity: z.enum(['work', 'off', 'subtle', 'expressive', 'vn']).optional(),
  visualScale: z.enum(['sm', 'md', 'lg']).nullable().optional(),
  workDesignEnabled: z.boolean().optional(),
  favoriteThemes: z.array(nonBlank(160)).max(64).optional(),
  botTreeSort: z.enum(['recent', 'manual']).optional(),
  botTreeOrder: z.array(nonBlank(160)).max(512).optional(),
};

export const userPreferences = z.strictObject({
  revision,
  ...userPreferencesFields,
});
export type UserPreferences = z.infer<typeof userPreferences>;

export const updateUserPreferencesInput = z.strictObject({
  expectedRevision: revision.optional(),
  ...userPreferencesFields,
});
export type UpdateUserPreferences = z.infer<typeof updateUserPreferencesInput>;

export const updateStatusReport = z.strictObject({
  enabled: z.boolean(),
  status: z.enum(['disabled', 'up-to-date', 'update-available', 'error']),
  currentVersion: z.string(),
  latestVersion: z.string().nullable(),
  releaseUrl: z.string().nullable(),
  publishedAt: z.string().nullable(),
  checkedAt: z.string().nullable(),
});
export type UpdateStatus = z.infer<typeof updateStatusReport>;
export const usageExportQuery = z
  .strictObject({
    ...usageRange,
    group: z.enum(['day', 'model', 'kind']).default('day'),
  })
  .refine(ordered, orderMessage);

const count = z.int().nonnegative();
const usd = z.number().nonnegative();
export const usageTotals = z.strictObject({
  calls: count,
  inputTokens: count,
  outputTokens: count,
  unknownInputCalls: count,
  unknownOutputCalls: count,
  reportedUsd: usd,
  estimatedUsd: usd,
  partialUsd: usd,
  partialCalls: count,
  unknownCostCalls: count,
  runningCalls: count,
  unreportedRefusedCalls: count.optional(),
  unreportedCancelledCalls: count.optional(),
  unreportedErrorCalls: count.optional(),
});
export type UsageTotals = z.infer<typeof usageTotals>;
export const usageReport = z.strictObject({
  from: z.string(),
  to: z.string(),
  timeZone: z.string().min(1).max(80),
  totals: usageTotals,
  days: z.array(usageTotals.extend({ day: z.string() })),
  models: z.array(usageTotals.extend({ modelId: z.string(), connectionId: z.string() })),
  kinds: z.array(usageTotals.extend({ kind: z.enum(USAGE_KINDS) })),
  undated: usageTotals,
  coverageSince: z.string(),
});
export type UsageReport = z.infer<typeof usageReport>;

export const backupSettings = z.strictObject({
  revision,
  enabled: z.boolean(),
  hour: z.int(),
  minute: z.int(),
  retain: z.int(),
  nextRunAt: z.string().nullable(),
});
export type BackupSettings = z.infer<typeof backupSettings>;
export const backupManifest = z.strictObject({
  format: z.literal('uimori-snapshot-v1'),
  id: z.string(),
  createdAt: z.string(),
  appVersion: z.string(),
  buildId: z.string(),
  schema: z.int(),
  bytes: z.int().nonnegative(),
  sha256: z.string(),
});
export type BackupManifest = z.infer<typeof backupManifest>;
export const backupStatus = z.strictObject({
  settings: backupSettings,
  status: z.enum(['idle', 'running', 'failed']),
  lastSuccess: backupManifest.nullable(),
  error: z.string().nullable(),
  warning: z.string().nullable(),
  backups: z.array(backupManifest),
});
export type BackupStatus = z.infer<typeof backupStatus>;
export const updateBackupSettingsInput = z.strictObject({
  enabled: z.boolean(),
  hour: z.int().min(0).max(23),
  minute: z.int().min(0).max(59),
  retain: z.int().min(1).max(30),
});
export type UpdateBackupSettings = z.infer<typeof updateBackupSettingsInput>;

const browserId = nonBlank(100);
const chatId = nonBlank(120);
const representation = z.enum(['original', 'translation']);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);

export const readerTarget = z.strictObject({
  chatId: z.string(),
  sourceId: z.string(),
  representation,
  contentHash: z.string().optional(),
  blockAnchor: z.string().optional(),
  offsetRatio: z.number().optional(),
  changedParagraph: z.int().nullable().optional(),
  highlightQuery: z.string().optional(),
});
export const readerTargetInput = z.strictObject({
  chatId: chatId.optional(),
  sourceId: nonBlank(120),
  representation,
  contentHash: sha256.optional(),
  blockAnchor: nonBlank(200).optional(),
  offsetRatio: z.number().min(0).max(1).optional(),
});
export type ReaderTargetInput = z.infer<typeof readerTargetInput>;

export const readingPosition = z.strictObject({
  clientId: z.string(),
  revision,
  updatedAt: z.string(),
  target: readerTarget,
});
export const readingPositions = z.strictObject({
  own: readingPosition.nullable(),
  other: readingPosition.nullable(),
});
export const saveReadingPositionInput = z.strictObject({
  chatId,
  clientId: browserId,
  target: readerTargetInput,
});
export type SaveReadingPosition = z.infer<typeof saveReadingPositionInput>;

export const bookmark = z.strictObject({
  id: z.string(),
  revision,
  target: readerTarget,
  title: z.string(),
  note: z.string(),
  quote: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const bookmarkTitle = nonBlank(BOOKMARK_TITLE_MAX_CHARS);
const bookmarkNote = z.string().max(BOOKMARK_NOTE_MAX_CHARS);
export const addBookmarkInput = z.strictObject({
  chatId,
  id: browserId,
  target: readerTargetInput,
  title: bookmarkTitle,
  note: bookmarkNote.default(''),
  quote: z.string().max(300).default(''),
});
export type AddBookmark = z.infer<typeof addBookmarkInput>;
export const updateBookmarkInput = z.strictObject({
  id: browserId,
  title: bookmarkTitle,
  note: bookmarkNote,
});
export type UpdateBookmark = z.infer<typeof updateBookmarkInput>;
export const deleteBookmarkInput = z.strictObject({ id: browserId });

export const pushPreferences = z.strictObject({
  main: z.boolean(),
  failures: z.boolean(),
  translation: z.boolean(),
  illustration: z.boolean(),
  showTitle: z.boolean(),
});
export const pushInfo = z.strictObject({
  available: z.boolean(),
  publicKey: z.string().nullable(),
  device: z
    .strictObject({ revision, preferences: pushPreferences, lastError: z.string().nullable() })
    .nullable(),
});
export const pushSubscription = z.strictObject({
  endpoint: z.string().max(4096),
  keys: z.strictObject({ p256dh: z.string().max(100), auth: z.string().max(100) }),
  expirationTime: z.number().nullable().optional(),
});
export type PushSubscriptionInput = z.infer<typeof pushSubscription>;
const pushClient = z.strictObject({ clientId: browserId });
export const subscribePushInput = z.strictObject({
  clientId: browserId,
  subscription: pushSubscription,
  preferences: pushPreferences,
});
export type SubscribePush = z.infer<typeof subscribePushInput>;
export const updatePushInput = z.strictObject({
  clientId: browserId,
  preferences: pushPreferences,
});
export type UpdatePush = z.infer<typeof updatePushInput>;
export const unsubscribePushInput = z.strictObject({
  clientId: browserId,
});
export type UnsubscribePush = z.infer<typeof unsubscribePushInput>;

const searchKind = z.enum(['original', 'translation', 'request']);
const manuscriptSearchFields = {
  query: nonBlank(500),
  kinds: z.array(searchKind).min(1).max(3),
  cursor: nonBlank(1500).nullable().optional(),
  limit: z.int().min(1).max(50).optional(),
};
export const manuscriptSearchInput = z.discriminatedUnion('scope', [
  z.strictObject({ ...manuscriptSearchFields, scope: z.literal('workspace') }),
  z.strictObject({ ...manuscriptSearchFields, scope: z.literal('chat'), chatId }),
  z.strictObject({ ...manuscriptSearchFields, scope: z.literal('bot'), botId: nonBlank(120) }),
]);
export type ManuscriptSearchInput = z.infer<typeof manuscriptSearchInput>;
export const manuscriptSearchResult = z.strictObject({
  items: z.array(
    z.strictObject({
      target: readerTarget,
      title: z.string(),
      botId: z.string(),
      sceneNumber: z.int(),
      matches: z.array(
        z.strictObject({
          kind: searchKind,
          contentHash: z.string(),
          blockAnchor: z.string().optional(),
          snippet: z.array(z.strictObject({ text: z.string(), match: z.boolean() })),
        })
      ),
    })
  ),
  nextCursor: z.string().nullable(),
  coverage: z.enum(['complete', 'building', 'partial']),
});

const metricPercentiles = z.strictObject({
  p50: z.number().nullable(),
  p95: z.number().nullable(),
  max: z.number().nullable(),
});
export const routeMetric = z.strictObject({
  method: z.string(),
  route: z.string(),
  count,
  notModified: count,
  errors: count,
  durationMs: metricPercentiles,
  responseBytes: metricPercentiles.extend({ total: z.number().nonnegative() }),
  sqlStatements: metricPercentiles,
  sqlMs: metricPercentiles,
});
export type RouteMetric = z.infer<typeof routeMetric>;
export const requestMetricsReport = z.strictObject({
  capacity: z.int().positive(),
  samples: count,
  routes: z.array(routeMetric),
});
export type RequestMetricsReport = z.infer<typeof requestMetricsReport>;

export const personalWorkspaceOperations = {
  readUsage: defineOperation('personal-workspace.readUsage', usagePeriod, usageReport),
  readBackups: defineOperation('personal-workspace.readBackups', z.strictObject({}), backupStatus),
  updateBackupSettings: defineOperation(
    'personal-workspace.updateBackupSettings',
    updateBackupSettingsInput,
    backupSettings
  ),
  startBackup: defineOperation(
    'personal-workspace.startBackup',
    z.strictObject({}),
    z.strictObject({ status: z.literal('running') })
  ),
  readReadingPositions: defineOperation(
    'personal-workspace.readReadingPositions',
    z.strictObject({ chatId, clientId: browserId }),
    readingPositions
  ),
  saveReadingPosition: defineOperation(
    'personal-workspace.saveReadingPosition',
    saveReadingPositionInput,
    readingPosition
  ),
  listBookmarks: defineOperation(
    'personal-workspace.listBookmarks',
    z.strictObject({ chatId }),
    z.array(bookmark)
  ),
  addBookmark: defineOperation('personal-workspace.addBookmark', addBookmarkInput, bookmark),
  updateBookmark: defineOperation(
    'personal-workspace.updateBookmark',
    updateBookmarkInput,
    bookmark
  ),
  deleteBookmark: defineOperation(
    'personal-workspace.deleteBookmark',
    deleteBookmarkInput,
    z.strictObject({ deleted: z.literal(true) })
  ),
  readPush: defineOperation('personal-workspace.readPush', pushClient, pushInfo),
  preparePush: defineOperation('personal-workspace.preparePush', pushClient, pushInfo),
  subscribePush: defineOperation('personal-workspace.subscribePush', subscribePushInput, pushInfo),
  updatePush: defineOperation('personal-workspace.updatePush', updatePushInput, pushInfo),
  unsubscribePush: defineOperation(
    'personal-workspace.unsubscribePush',
    unsubscribePushInput,
    pushInfo
  ),
  testPush: defineOperation(
    'personal-workspace.testPush',
    pushClient,
    z.strictObject({ status: z.literal('queued') })
  ),
  searchManuscripts: defineOperation(
    'personal-workspace.searchManuscripts',
    manuscriptSearchInput,
    manuscriptSearchResult
  ),
  readActivityFeed: defineOperation(
    'personal-workspace.readActivityFeed',
    z.strictObject({}),
    z.looseObject({
      items: z.array(z.looseObject({ chatId: z.string(), acknowledgementKey: z.string() })),
      running: z.array(z.looseObject({ chatId: z.string() })),
    })
  ),
  acknowledgeChatActivity: defineOperation(
    'personal-workspace.acknowledgeChatActivity',
    z.strictObject({
      chatId,
      keys: z.array(z.string().min(2).max(1024)).max(100),
    }),
    z.strictObject({ ok: z.literal(true) })
  ),
  readChatActivityAcknowledgements: defineOperation(
    'personal-workspace.readChatActivityAcknowledgements',
    z.strictObject({ chatId }),
    z.strictObject({ keys: z.array(z.string()) })
  ),
  readHealth: defineOperation(
    'personal-workspace.readHealth',
    z.strictObject({}),
    z.strictObject({
      ready: z.literal(true),
      version: z.string(),
      testMode: z.boolean(),
      buildId: z.string(),
      instanceId: z.string(),
      dbPath: z.string(),
      mode: z.enum(['self-host', 'local-provider-runtime']),
      supportedProtocols: z.array(z.string()),
    })
  ),
  readSession: defineOperation(
    'personal-workspace.readSession',
    z.strictObject({}),
    z.strictObject({
      required: z.boolean(),
      authenticated: z.boolean(),
      maintenance: z
        .strictObject({
          status: z.enum(['open', 'closed']),
          epoch: z.int().nonnegative(),
          reason: z.string().optional(),
          updatedAt: z.string(),
          forcedClosed: z.boolean(),
        })
        .optional(),
    })
  ),
  loginSession: defineOperation(
    'personal-workspace.loginSession',
    z.strictObject({ token: z.string().max(1000) }),
    z.strictObject({
      required: z.boolean(),
      authenticated: z.boolean(),
      maintenance: z
        .strictObject({
          status: z.enum(['open', 'closed']),
          epoch: z.int().nonnegative(),
          reason: z.string().optional(),
          updatedAt: z.string(),
          forcedClosed: z.boolean(),
        })
        .optional(),
    })
  ),
  logoutSession: defineOperation(
    'personal-workspace.logoutSession',
    z.strictObject({}),
    z.strictObject({
      required: z.boolean(),
      authenticated: z.boolean(),
    })
  ),
  readDiagnosticsMetrics: defineOperation(
    'personal-workspace.readDiagnosticsMetrics',
    z.strictObject({}),
    requestMetricsReport
  ),
  readUpdateStatus: defineOperation(
    'personal-workspace.readUpdateStatus',
    z.strictObject({}),
    updateStatusReport
  ),
  checkUpdateStatus: defineOperation(
    'personal-workspace.checkUpdateStatus',
    z.strictObject({}),
    updateStatusReport
  ),
  readInputSuggestionSettings: defineOperation(
    'personal-workspace.readInputSuggestionSettings',
    z.strictObject({}),
    inputSuggestionSettings
  ),
  updateInputSuggestionSettings: defineOperation(
    'personal-workspace.updateInputSuggestionSettings',
    updateInputSuggestionSettings,
    inputSuggestionSettings
  ),
  readInputSuggestionStats: defineOperation(
    'personal-workspace.readInputSuggestionStats',
    z.strictObject({}),
    inputSuggestionStats
  ),
  recordInputSuggestionEvent: defineOperation(
    'personal-workspace.recordInputSuggestionEvent',
    z.strictObject({ event: inputSuggestionStats.keyof() }),
    inputSuggestionStats
  ),
  readUserPreferences: defineOperation(
    'personal-workspace.readUserPreferences',
    z.strictObject({}),
    userPreferences
  ),
  updateUserPreferences: defineOperation(
    'personal-workspace.updateUserPreferences',
    updateUserPreferencesInput,
    userPreferences
  ),
};
