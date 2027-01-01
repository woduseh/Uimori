import { readImportReceipt, saveImportReceipt } from '../library/import-operations.js';
import {
  checkedPortableIllustrationReferences,
  remapIllustrationPackageReferences,
} from '../illustration/illustration-reference-copy.js';
import type { Store } from '../store.js';
import {
  CHAT_BACKUP_FORMAT,
  CHAT_BACKUP_VERSION,
  type ChatBackupImport,
  type ChatCopy,
} from '../../core/chat-backup.js';
import {
  captureChatCopy,
  checkedCopyProfile,
  restoreChatCopy,
  validatePortableNarrativeLedger,
  validatePortableWorkControlsState,
  validatePortableWorkState,
} from './chat-copy.js';
import { inspectTransferRequirements } from '../../core/native-transfer-requirements.js';
import type { PortableNarrativeGraph } from '../../core/narrative-entities.js';
import { remapLedgerPayloadIds, validateNarrativeReadScope } from '../../core/narrative-ledger.js';
import type { NativeOpeningStaging } from '../../core/native-work.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import {
  captureResourceBundle,
  type ImportedGraphIdMaps,
  importPreparedResourceBundle,
  bundleDigest,
} from '../library/resource-bundle.js';
import { validateChatTranscript } from '../../core/chat-transcript.js';
import { validateChatVariableState } from '../../core/chat-variables.js';
import { fields, record } from '../request-validation.js';
import { readFileSync } from 'node:fs';
import {
  type ArchiveBackup,
  exportNativeArchive,
  readPreparedArchive,
  deletePreparedArchive,
  type PreparedArchive,
} from '../library/native-transfer-archive.js';
import { AppError } from '../app-errors.js';
import type { ImportChatBackupArchive } from '#contracts/operations';

type ImportedEntries = { key: string; source: { id: string } }[];
type ImportedContentEntries = {
  key: string;
  source: { id: string };
  narrativeGraph?: PortableNarrativeGraph;
}[];

function remapNativeOpeningStaging(
  staging: NativeOpeningStaging,
  entityIdMap: ReadonlyMap<string, string>
): NativeOpeningStaging {
  const mapIds = (ids: readonly string[] | undefined) => {
    if (!ids) return undefined;
    const mapped = ids
      .map((id) => entityIdMap.get(id))
      .filter((id): id is string => typeof id === 'string');
    return mapped.length > 0 ? [...new Set(mapped)] : undefined;
  };
  const focalEntityId = staging.focalEntityId ? entityIdMap.get(staging.focalEntityId) : undefined;
  const locationId = staging.locationId ? entityIdMap.get(staging.locationId) : undefined;
  const presentIds = mapIds(staging.presentIds);
  const absentIds = mapIds(staging.absentIds);
  return {
    ...(focalEntityId ? { focalEntityId } : {}),
    ...(presentIds ? { presentIds } : {}),
    ...(absentIds ? { absentIds } : {}),
    ...(locationId ? { locationId } : {}),
    ...(staging.situationTags?.length ? { situationTags: [...staging.situationTags] } : {}),
    ...(staging.activeThreadIds?.length ? { activeThreadIds: [...staging.activeThreadIds] } : {}),
  };
}

function remapRestoredResources(
  store: Store,
  copy: ChatCopy,
  file: { contents: ImportedContentEntries; prompts: ImportedEntries },
  imported: ReadonlyMap<string, string>,
  graphIdMaps?: ReadonlyMap<string, ImportedGraphIdMaps>
): void {
  const ids = (entries: ImportedEntries) =>
    new Map(entries.map((entry) => [entry.source.id, imported.get(entry.key)!]));
  const contents = ids(file.contents),
    prompts = ids(file.prompts);
  const content = (id: string) => {
    const target = contents.get(id);
    if (!target) throw new AppError(400, 'CHAT_BACKUP_INVALID');
    return target;
  };
  const originalBotId = copy.transcript.packageAttachments.find((ref) => ref.role === 'bot')?.id;
  const botEntry = originalBotId
    ? file.contents.find((entry) => entry.source.id === originalBotId)
    : undefined;
  if (botEntry?.narrativeGraph) {
    const importedBotId = imported.get(botEntry.key);
    if (importedBotId) {
      const exactMaps = graphIdMaps?.get(botEntry.key);
      let entityIdMap: ReadonlyMap<string, string>;
      let epistemicIdMap: ReadonlyMap<string, string>;
      let relationIdMap: ReadonlyMap<string, string>;
      if (exactMaps) {
        entityIdMap = exactMaps.entityIdMap;
        epistemicIdMap = exactMaps.epistemicIdMap;
        relationIdMap = exactMaps.relationIdMap;
      } else {
        const importedGraph = readNarrativeGraph(store.db, importedBotId);
        const newEntityBySlug = new Map(importedGraph.entities.map((e) => [e.slug, e.id]));
        const newEpistemicBySlug = new Map(importedGraph.epistemics.map((ep) => [ep.slug, ep.id]));
        const fallbackEntities = new Map<string, string>();
        for (const oldEntity of botEntry.narrativeGraph.entities) {
          const mapped = newEntityBySlug.get(oldEntity.slug);
          if (mapped) fallbackEntities.set(oldEntity.id, mapped);
        }
        const fallbackEpistemics = new Map<string, string>();
        for (const oldEpistemic of botEntry.narrativeGraph.epistemics) {
          const mapped = newEpistemicBySlug.get(oldEpistemic.slug);
          if (mapped) fallbackEpistemics.set(oldEpistemic.id, mapped);
        }
        const remainingRelations = [...importedGraph.relations];
        const fallbackRelations = new Map<string, string>();
        for (const oldRel of botEntry.narrativeGraph.relations) {
          const mappedFrom = fallbackEntities.get(oldRel.fromEntityId) ?? oldRel.fromEntityId;
          const mappedTo = fallbackEntities.get(oldRel.toEntityId) ?? oldRel.toEntityId;
          const mappedEpistemic =
            oldRel.epistemicId === null
              ? null
              : (fallbackEpistemics.get(oldRel.epistemicId) ?? oldRel.epistemicId);
          const matchIdx = remainingRelations.findIndex(
            (rel) =>
              rel.fromEntityId === mappedFrom &&
              rel.toEntityId === mappedTo &&
              rel.relationKind === oldRel.relationKind &&
              rel.direction === oldRel.direction &&
              rel.visibility === oldRel.visibility &&
              rel.epistemicId === mappedEpistemic &&
              rel.summaryMd === oldRel.summaryMd &&
              rel.voiceHintMd === oldRel.voiceHintMd
          );
          if (matchIdx >= 0) {
            const [matched] = remainingRelations.splice(matchIdx, 1);
            if (matched) fallbackRelations.set(oldRel.id, matched.id);
          }
        }
        entityIdMap = fallbackEntities;
        epistemicIdMap = fallbackEpistemics;
        relationIdMap = fallbackRelations;
      }
      if (entityIdMap.size || epistemicIdMap.size || relationIdMap.size) {
        // Outfit keys use canonical entity IDs. Remap both sides of a replay so
        // imported IDs do not look like manual changes to the state.
        const remapOutfits = (state?: Record<string, unknown> | null) => {
          const outfits = state?.outfits;
          if (!state || !outfits || typeof outfits !== 'object' || Array.isArray(outfits)) return;
          state.outfits = Object.fromEntries(
            Object.entries(outfits).map(([id, value]) => [entityIdMap.get(id) ?? id, value])
          );
        };
        remapOutfits(copy.state.rootWorkState);
        for (const message of copy.state.messages ?? []) {
          remapOutfits(message.workState);
          remapOutfits(message.scriptReplay?.baseWorkState);
          remapOutfits(message.scriptReplay?.appliedWorkState);
        }
        if (copy.state.narrativeLedger?.length) {
          copy.state.narrativeLedger = copy.state.narrativeLedger.map((ev) => ({
            ...ev,
            payload: remapLedgerPayloadIds(ev.payload, entityIdMap, epistemicIdMap, relationIdMap),
          }));
        }
        if (copy.state.messages?.length) {
          copy.state.messages = copy.state.messages.map((msg) =>
            msg.nativeOpening?.staging
              ? {
                  ...msg,
                  nativeOpening: {
                    ...msg.nativeOpening,
                    staging: remapNativeOpeningStaging(msg.nativeOpening.staging, entityIdMap),
                  },
                }
              : msg
          );
        }
      }
    }
  }
  if (copy.state.illustrationReferences)
    remapIllustrationPackageReferences(copy.state.illustrationReferences, contents);
  copy.transcript.packageAttachments = copy.transcript.packageAttachments.map((ref) => ({
    ...ref,
    id: content(ref.id),
    revision: 1,
  }));
  const prompt = prompts.get(copy.state.profile.pinned?.mainPromptPresetId ?? '');
  copy.state.profile.pinned = prompt ? { mainPromptPresetId: prompt } : undefined;
}

function checkedBackup(value: unknown) {
  const body = record(value);
  if (
    body.format === CHAT_BACKUP_FORMAT &&
    typeof body.version === 'number' &&
    Number.isSafeInteger(body.version) &&
    body.version > CHAT_BACKUP_VERSION
  ) {
    throw new AppError(400, 'NATIVE_TRANSFER_UNSUPPORTED_VERSION');
  }
  fields(body, ['format', 'version', 'createdAt', 'title', 'resources', 'chats', 'notices']);
  if (
    body.format !== CHAT_BACKUP_FORMAT ||
    body.version !== CHAT_BACKUP_VERSION ||
    !Array.isArray(body.chats) ||
    !body.chats.length
  )
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const chats = body.chats.map((raw) => {
    const copy = record(raw);
    const transcript = validateChatTranscript(copy.transcript);
    const state = { ...record(copy.state) };
    checkedCopyProfile(state.profile);
    if (state.illustrationReferences !== undefined)
      checkedPortableIllustrationReferences(state.illustrationReferences);
    delete state.storyGuide;
    delete state.storyGuideCards;
    delete state.storyGuidePolicyHash;
    delete state.illustrationContinuity;
    if (state.narrativeLedger !== undefined) {
      validatePortableNarrativeLedger(state.narrativeLedger, transcript.entries.length);
    }
    if (Array.isArray(state.messages)) {
      for (const message of state.messages) {
        if (
          message &&
          typeof message === 'object' &&
          'readScope' in message &&
          (message as { readScope?: unknown }).readScope !== undefined
        ) {
          try {
            validateNarrativeReadScope((message as { readScope?: unknown }).readScope);
          } catch {
            throw new AppError(400, 'CHAT_BACKUP_INVALID');
          }
        }
        if (
          message &&
          typeof message === 'object' &&
          'nativeOpening' in message &&
          (message as { nativeOpening?: unknown }).nativeOpening !== undefined
        ) {
          const opening = (message as { nativeOpening?: { visualPresetId?: unknown } })
            .nativeOpening;
          if (
            opening &&
            typeof opening === 'object' &&
            opening.visualPresetId !== undefined &&
            (typeof opening.visualPresetId !== 'string' ||
              opening.visualPresetId.trim().length === 0 ||
              opening.visualPresetId.trim().length > 120)
          ) {
            throw new AppError(400, 'CHAT_BACKUP_INVALID');
          }
        }
      }
    }
    validatePortableWorkControlsState(state);
    if (state.rootWorkState !== undefined) {
      validatePortableWorkState(state.rootWorkState);
    }
    if (Array.isArray(state.messages)) {
      for (const message of state.messages) {
        if (
          message &&
          typeof message === 'object' &&
          'workState' in message &&
          (message as { workState?: unknown }).workState !== undefined
        ) {
          validatePortableWorkState((message as { workState?: unknown }).workState);
        }
      }
    }
    validateChatVariableState(state.variables);
    if (!Array.isArray(state.checkpoints) || !Array.isArray(copy.illustrations))
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    state.checkpoints.forEach((checkpoint) => {
      if (checkpoint !== null) validateChatVariableState(checkpoint);
    });
    return { ...copy, state };
  });
  return { ...body, chats } as ArchiveBackup & { resources?: unknown };
}

export function exportChatBackupArchive(store: Store, chatId: string) {
  const chat = store.chat(chatId),
    copy = captureChatCopy(store, chatId, undefined, true);
  if (copy.state.profile.pinned) delete copy.state.profile.pinned.mainModel;
  const selected = new Map<string, { kind: 'content' | 'prompt-preset'; id: string }>();
  for (const ref of copy.transcript.packageAttachments)
    selected.set(`content:${ref.id}`, { kind: 'content', id: ref.id });
  const prompt = copy.state.profile.pinned?.mainPromptPresetId;
  if (prompt) selected.set(`prompt:${prompt}`, { kind: 'prompt-preset', id: prompt });
  const resources = captureResourceBundle(store, [...selected.values()], 'preserve');
  resources.version = inspectTransferRequirements({
    ...resources,
    chatCopies: [copy],
  }).minimumVersion;
  return exportNativeArchive(store, resources, {
    format: CHAT_BACKUP_FORMAT,
    version: CHAT_BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    title: chat.title,
    chats: [copy],
  });
}

export function importPreparedChatBackup(
  store: Store,
  prepared: PreparedArchive,
  idempotencyKey: string
): ChatBackupImport {
  const file = prepared.manifest.resources;
  const original = checkedBackup(prepared.manifest.backup);
  const key = `chat:${idempotencyKey}`,
    digest = bundleDigest({ ...prepared.manifest, backup: original });
  const binary = new Map(prepared.images.map((image) => [`archive:${image.hash}`, image]));
  return store.transaction(() => {
    const prior = readImportReceipt<{ chatIds: string[]; sources: number }>(store, key, digest);
    if (prior) {
      const chats = prior.chatIds.map((id) => store.chat(id));
      return {
        chat: chats[0]!,
        chats,
        created: false,
        sources: prior.sources,
      };
    }
    const graphIdMaps = new Map<string, ImportedGraphIdMaps>();
    const receipt = importPreparedResourceBundle(
      store,
      file,
      prepared.images,
      {
        idempotencyKey: `resources:${key}`,
      },
      graphIdMaps,
      prepared.media ?? []
    );
    const imported = new Map(receipt.items.map((item) => [item.key, item.id]));
    const chats = original.chats.map((originalCopy, index) => {
      const copy = structuredClone(originalCopy);
      remapRestoredResources(store, copy, file, imported, graphIdMaps);
      return restoreChatCopy(
        store,
        copy,
        `restore:${key}:${index}`,
        copy.transcript.title,
        (reference) => {
          const image = binary.get(reference);
          if (!image) throw new AppError(400, 'CHAT_BACKUP_INVALID');
          return readFileSync(image.path);
        }
      );
    });
    const sources = original.chats.reduce((sum, copy) => sum + copy.transcript.entries.length, 0);
    saveImportReceipt(store, key, digest, { chatIds: chats.map((chat) => chat.id), sources });
    return { chat: chats[0]!, chats, created: true, sources };
  });
}

export function importChatBackupArchiveRequest(
  store: Store,
  input: ImportChatBackupArchive
): ChatBackupImport {
  const { preparedId: id, digest } = input,
    key = `chat:archive-request:${input.idempotencyKey}`;
  const command = bundleDigest({ id, digest });
  const result = store.transaction(() => {
    const prior = readImportReceipt<{ chatIds: string[]; sources: number }>(store, key, command);
    if (prior) {
      const chats = prior.chatIds.map((chatId) => store.chat(chatId));
      return {
        chat: chats[0]!,
        chats,
        created: false,
        sources: prior.sources,
      };
    }
    const result = importPreparedChatBackup(
      store,
      readPreparedArchive(store, id, digest, 'chat'),
      `archive:${input.idempotencyKey}`
    );
    saveImportReceipt(store, key, command, {
      chatIds: result.chats.map((chat) => chat.id),
      sources: result.sources,
    });
    return result;
  });
  deletePreparedArchive(store, id);
  return result;
}
