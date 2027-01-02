import { chatEndpoints, risuEndpoints, risuPresetEndpoints } from '#contracts';
import type { ChatProfile } from '../../../core/product.js';
import type { ContentAttachment } from '../../../core/risu-content.js';
import { isRisuChatExportPayload } from '../../../core/risu-chat-import.js';
import {
  RISU_IMPORT_MAX_BYTES,
  RISU_IMPORT_MAX_UPLOAD_BYTES,
  type RisuImportKind,
  type RisuImportPreview,
  type RisuImportResult,
  type RisuImportSource,
  type RisuImportStagedSource,
} from '../../../core/risu-import.js';
import type { RisuPresetImportPreview, RisuPresetImportResult } from '../../../core/risu-preset.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { UiError } from '../../lib/ui-error.js';
import { readImportSource, readLargeImportSource } from './import-source.js';
import {
  applyUimoriResourceSelection,
  isUimoriBackupFileName,
  prepareUimoriBackupFile,
  type UimoriBackupGuidance,
  type UimoriResourceSelection,
} from './UimoriBackupImport.js';

export function risuImportReference(
  source: RisuImportSource | RisuImportStagedSource,
  preparedId?: string
) {
  return preparedId ? { preparedId } : { source };
}

export type BatchImportItem =
  | {
      id: string;
      entryKind: 'risu';
      fileName: string;
      source: RisuImportSource | RisuImportStagedSource;
      requestedKind: RisuImportKind | '';
      preview: RisuImportPreview;
      idempotencyKey: string;
      applied?: RisuImportResult;
    }
  | {
      id: string;
      entryKind: 'preset';
      fileName: string;
      source: RisuImportSource;
      preview: RisuPresetImportPreview;
      idempotencyKey: string;
      applied?: RisuPresetImportResult;
    }
  | {
      id: string;
      entryKind: 'uimori';
      fileName: string;
      selection: UimoriResourceSelection;
      applied?: { count: number };
    };

export type PreparedSingleFile =
  | { kind: 'risu'; source: RisuImportSource | RisuImportStagedSource; preview: RisuImportPreview }
  | { kind: 'preset'; source: RisuImportSource; preview: RisuPresetImportPreview }
  | { kind: 'uimori'; selection: UimoriResourceSelection }
  | { kind: 'redirect'; guidance: UimoriBackupGuidance };

export type ImportKindSelection = RisuImportKind | 'preset' | '';

export const UNIFIED_IMPORT_ACCEPT =
  '.charx,.jpg,.jpeg,.png,.risum,.risup,.risupreset,.json,.uimori,application/json,image/png,image/jpeg';

const PRESET_ONLY_EXT_RE = /\.(risup|risupreset)$/i;
const CARD_OR_MODULE_EXT_RE = /\.(charx|jpe?g|png|risum|json)$/i;
const CARD_OR_MODULE_KEYS = ['spec', 'type', 'data', 'module', 'lorebook'] as const;
const PRESET_STRING_MARKER_KEYS = [
  'customPromptTemplateToggle',
  'templateDefaultVariables',
  'mainPrompt',
  'jailbreak',
  'globalNote',
  'instructChatTemplate',
  'JinjaTemplate',
  'autoSuggestPrompt',
  'groupTemplate',
  'systemContentReplacement',
] as const;

export function isLikelyRisuPresetJson(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const doc = parsed as Record<string, unknown>;
  if (doc._fileType === 'risup') {
    return Boolean(
      doc._presetData && typeof doc._presetData === 'object' && !Array.isArray(doc._presetData)
    );
  }
  if (CARD_OR_MODULE_KEYS.some((key) => doc[key] !== undefined)) return false;
  if (Array.isArray(doc.promptTemplate)) return true;
  return PRESET_STRING_MARKER_KEYS.some((key) => typeof doc[key] === 'string');
}

function decodeBase64Json(base64: string): unknown {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
  } catch {
    return null;
  }
}

export async function prepareUnifiedSingleFile(
  file: File,
  requestedKind: ImportKindSelection,
  signal: AbortSignal,
  onLargeFileNotice?: (message: string) => void
): Promise<PreparedSingleFile> {
  if (file.size === 0) throw new UiError('빈 파일은 가져올 수 없어요.');

  if (isUimoriBackupFileName(file.name)) {
    const prepared = await prepareUimoriBackupFile(file, signal);
    if (prepared.kind === 'redirect') return { kind: 'redirect', guidance: prepared.guidance };
    return { kind: 'uimori', selection: prepared.selection };
  }

  if (PRESET_ONLY_EXT_RE.test(file.name)) {
    if (file.size > RISU_IMPORT_MAX_BYTES) {
      throw new UiError(
        `프롬프트 프리셋 파일은 ${formatNumber(Math.round(RISU_IMPORT_MAX_BYTES / 1024 / 1024))} MiB 이하여야 해요.`
      );
    }
    const source = await readImportSource(file, signal);
    const preview = (await callEndpoint(
      risuPresetEndpoints.prepare,
      { source },
      signal
    )) as RisuPresetImportPreview;
    return { kind: 'preset', source, preview };
  }

  if (!CARD_OR_MODULE_EXT_RE.test(file.name)) {
    throw new UiError(
      'CHARX, JPEG, PNG, JSON, .risum, .risup 또는 .uimori 자료 백업을 선택해 주세요.'
    );
  }

  if (file.size > RISU_IMPORT_MAX_UPLOAD_BYTES) {
    throw new UiError(
      `파일은 ${formatNumber(Math.round(RISU_IMPORT_MAX_UPLOAD_BYTES / 1024 / 1024))} MiB 이하여야 해요.`
    );
  }

  const cardKind: RisuImportKind | '' = requestedKind === 'preset' ? '' : requestedKind;

  if (/\.json$/i.test(file.name) && file.size <= RISU_IMPORT_MAX_BYTES) {
    const source = await readImportSource(file, signal);
    const parsed = decodeBase64Json(source.base64);
    if (isRisuChatExportPayload(parsed)) {
      throw new UiError(
        '이 파일은 RisuAI 채팅 대화 기록이에요. 서재 또는 봇 목록에서 대상 봇 메뉴의 ‘RisuAI 채팅 가져오기’에서 불러와 주세요.'
      );
    }
    const tryPreset = async (): Promise<PreparedSingleFile> => {
      const presetPreview = (await callEndpoint(
        risuPresetEndpoints.prepare,
        { source },
        signal
      )) as RisuPresetImportPreview;
      return { kind: 'preset', source, preview: presetPreview };
    };
    const tryCard = async (): Promise<PreparedSingleFile> => {
      const preview = (await callEndpoint(
        risuEndpoints.prepare,
        {
          source,
          ...(cardKind ? { kind: cardKind } : {}),
        },
        signal
      )) as RisuImportPreview;
      return { kind: 'risu', source, preview };
    };
    const preferPreset =
      requestedKind === 'preset' || (requestedKind === '' && isLikelyRisuPresetJson(parsed));
    if (preferPreset) {
      try {
        return await tryPreset();
      } catch (presetErr) {
        if (presetErr instanceof ApiError && presetErr.status >= 400 && presetErr.status < 500) {
          try {
            return await tryCard();
          } catch {
            throw presetErr;
          }
        }
        throw presetErr;
      }
    }
    try {
      return await tryCard();
    } catch (cardErr) {
      if (
        requestedKind === '' &&
        cardErr instanceof ApiError &&
        cardErr.status >= 400 &&
        cardErr.status < 500
      ) {
        try {
          return await tryPreset();
        } catch {
          throw cardErr;
        }
      }
      throw cardErr;
    }
  }

  if (file.size > RISU_IMPORT_MAX_BYTES) {
    onLargeFileNotice?.(
      `${formatNumber(Math.round(RISU_IMPORT_MAX_BYTES / 1024 / 1024))} MiB가 넘는 파일이라 먼저 올린 뒤 확인해요. 원본 파일은 앱에 보관하지 않아요.`
    );
  }
  const nextSource = await readLargeImportSource(file, signal);
  try {
    const nextPreview = (await callEndpoint(
      risuEndpoints.prepare,
      {
        source: nextSource,
        ...(cardKind ? { kind: cardKind } : {}),
      },
      signal
    )) as RisuImportPreview;
    return { kind: 'risu', source: nextSource, preview: nextPreview };
  } catch (cardErr) {
    if ('uploadId' in nextSource) {
      void callEndpoint(risuEndpoints.discard, { uploadId: nextSource.uploadId }).catch(() => {});
    }
    throw cardErr;
  }
}

export async function prepareBatchFiles(
  files: readonly File[],
  defaultKind: ImportKindSelection,
  signal: AbortSignal
): Promise<{
  items: BatchImportItem[];
  skippedNotices: string[];
}> {
  const items: BatchImportItem[] = [];
  const skippedNotices: string[] = [];

  try {
    for (const file of files) {
      const itemKindHint: ImportKindSelection = /\.risum$/i.test(file.name)
        ? 'module'
        : defaultKind;
      const prepared = await prepareUnifiedSingleFile(file, itemKindHint, signal);
      if (prepared.kind === 'redirect') {
        skippedNotices.push(
          `‘${file.name}’ 파일은 백업 전용 형식이라 제외했어요. 설정의 백업과 복원에서 불러와 주세요.`
        );
        continue;
      }
      if (prepared.kind === 'uimori') {
        items.push({
          id: crypto.randomUUID(),
          entryKind: 'uimori',
          fileName: file.name,
          selection: prepared.selection,
        });
      } else if (prepared.kind === 'preset') {
        items.push({
          id: crypto.randomUUID(),
          entryKind: 'preset',
          fileName: file.name,
          source: prepared.source,
          preview: prepared.preview,
          idempotencyKey: crypto.randomUUID(),
        });
      } else {
        items.push({
          id: crypto.randomUUID(),
          entryKind: 'risu',
          fileName: file.name,
          source: prepared.source,
          requestedKind: itemKindHint === 'preset' ? '' : itemKindHint,
          preview: prepared.preview,
          idempotencyKey: crypto.randomUUID(),
        });
      }
    }
    return { items, skippedNotices };
  } catch (cause) {
    discardBatchStaging(items);
    throw cause;
  }
}

export function discardBatchStaging(items: readonly BatchImportItem[]): void {
  for (const item of items) {
    if (item.entryKind !== 'risu' || item.applied) continue;
    const preparedId = item.preview.preparedId;
    const uploadId = item.source.uploadId;
    if (preparedId || uploadId) {
      void callEndpoint(risuEndpoints.discard, {
        ...(preparedId ? { preparedId } : {}),
        ...(uploadId ? { uploadId } : {}),
      }).catch(() => {});
    }
  }
}

export function batchHasUnsupported(items: readonly BatchImportItem[]): boolean {
  return items.some((item) => {
    if (item.entryKind === 'risu') {
      return item.preview.findings.some((finding) => finding.level === 'unsupported');
    }
    if (item.entryKind === 'preset') {
      return item.preview.findings.some((finding) => finding.level === 'unsupported');
    }
    return false;
  });
}

// Keep the original file order for both the review and the chat, even though
// we submit its bot last. Only Risu imports participate in automatic attachment.
export function batchChatSelection(items: readonly BatchImportItem[]) {
  const bot = items.find((item) => item.entryKind === 'risu' && item.preview.kind === 'bot');
  if (!bot) return null;
  const persona = items.find(
    (item) => item.entryKind === 'risu' && item.preview.kind === 'persona'
  );
  const preset = items.findLast((item) => item.entryKind === 'preset');
  return {
    bot,
    includes: (item: BatchImportItem) =>
      item === bot ||
      item === persona ||
      item === preset ||
      (item.entryKind === 'risu' && item.preview.kind === 'module'),
  };
}

export type BatchImportResult = {
  createdChatId: string | null;
  profileAttachFailed: boolean;
  importedCount: number;
};

export async function applyBatchItems(options: {
  items: BatchImportItem[];
  allowPartial: boolean;
  createChat: boolean;
  onItemApplied: (itemId: string, updated: BatchImportItem) => void;
}): Promise<BatchImportResult> {
  const { items, allowPartial, createChat, onItemApplied } = options;
  const selection = createChat ? batchChatSelection(items) : null;

  // Apply non-bot attachments and presets first so they exist in store before wiring chat profile.
  const ordered = selection
    ? [...items.filter((item) => item !== selection.bot), selection.bot]
    : items;

  const importedModules: { id: string; revision: number }[] = [];
  let importedPersona: { id: string; revision: number } | null = null;
  let importedBot: { id: string; revision: number } | null = null;
  let mainPromptPresetId: string | undefined;
  let createdChatId: string | null = null;

  for (const current of ordered) {
    if (current.entryKind === 'uimori') {
      const applied = current.applied ?? (await applyUimoriResourceSelection(current.selection));
      if (!current.applied) onItemApplied(current.id, { ...current, applied });
      continue;
    }
    if (current.entryKind === 'preset') {
      const applied =
        current.applied ??
        ((await callEndpoint(risuPresetEndpoints.apply, {
          source: current.source,
          digest: current.preview.digest,
          allowPartial,
          idempotencyKey: current.idempotencyKey,
        })) as RisuPresetImportResult);
      if (!current.applied) onItemApplied(current.id, { ...current, applied });
      if (selection?.includes(current)) mainPromptPresetId = applied.preset.id;
      continue;
    }

    const shouldCreateChat = current === selection?.bot;
    const applied =
      current.applied ??
      ((await callEndpoint(risuEndpoints.apply, {
        ...risuImportReference(current.source, current.preview.preparedId),
        ...(current.requestedKind ? { kind: current.requestedKind } : {}),
        digest: current.preview.digest,
        allowPartial,
        createChat: shouldCreateChat,
        idempotencyKey: current.idempotencyKey,
      })) as RisuImportResult);
    if (!current.applied) onItemApplied(current.id, { ...current, applied });

    const rootItem = applied.receipt.items.find((entry) => entry.root) ?? applied.receipt.items[0];
    if (rootItem && selection?.includes(current)) {
      if (current.preview.kind === 'module') {
        importedModules.push({ id: rootItem.id, revision: rootItem.revision });
      } else if (current.preview.kind === 'persona') {
        importedPersona = { id: rootItem.id, revision: rootItem.revision };
      } else if (shouldCreateChat) {
        importedBot = { id: rootItem.id, revision: rootItem.revision };
      }
    }
    if (shouldCreateChat && applied.chat) {
      createdChatId = applied.chat.id;
    }
  }

  let profileAttachFailed = false;
  if (
    createdChatId &&
    (importedModules.length > 0 || importedPersona !== null || mainPromptPresetId)
  ) {
    try {
      const profile = (await callEndpoint(chatEndpoints.readProfile, {
        chatId: createdChatId,
      })) as ChatProfile;
      const existingAttachments = profile.packageAttachments ?? [];
      const botAttachment =
        existingAttachments.find((entry) => entry.role === 'bot') ??
        (importedBot
          ? ({ id: importedBot.id, revision: importedBot.revision, role: 'bot' } as const)
          : null);
      const nextAttachments: ContentAttachment[] = [];
      if (botAttachment) nextAttachments.push(botAttachment);
      const personaAttachment = importedPersona
        ? ({
            id: importedPersona.id,
            revision: importedPersona.revision,
            role: 'persona',
          } as const)
        : existingAttachments.find((entry) => entry.role === 'persona');
      if (personaAttachment) nextAttachments.push(personaAttachment);

      const seenModuleIds = new Set<string>();
      for (const existing of existingAttachments) {
        if (existing.role === 'module' && !seenModuleIds.has(existing.id)) {
          seenModuleIds.add(existing.id);
          nextAttachments.push(existing);
        }
      }
      for (const mod of importedModules) {
        if (!seenModuleIds.has(mod.id)) {
          seenModuleIds.add(mod.id);
          nextAttachments.push({ id: mod.id, revision: mod.revision, role: 'module' });
        }
      }

      await callEndpoint(chatEndpoints.updateProfile, {
        chatId: createdChatId,
        packageAttachments: nextAttachments,
        ...(mainPromptPresetId
          ? {
              pinned: {
                ...(profile.pinned ?? {}),
                mainPromptPresetId,
              },
            }
          : {}),
      });
    } catch {
      profileAttachFailed = true;
    }
  }

  return {
    createdChatId,
    profileAttachFailed,
    importedCount: items.length,
  };
}
