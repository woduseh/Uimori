import { sha256Hex } from '../../core/sha256.js';
import { randomUUID } from 'node:crypto';
import { splitSource, type SourceBlock } from '../../core/source-blocks.js';
import type { PortableIllustration, PortableIllustrationAnchor } from '../../core/chat-backup.js';
import {
  illustrationTargetSet,
  type IllustrationTarget,
} from '../../core/illustration-storyboard.js';
import type { Store } from '../store.js';
import {
  illustrationPresentation,
  newIllustrationPresentation,
  saveIllustrationPresentation,
} from './illustration-presentation.js';
import { successfulTranslation } from '../execution/translation-artifacts.js';
import { storeImage } from './image-storage.js';
import { readExternalBlob, readExternalBlobAsync } from '../db/blob-store.js';
import { AppError } from '../app-errors.js';

const portableAnchor = (
  blocks: SourceBlock[],
  anchor: string
): PortableIllustrationAnchor | undefined => {
  const block = blocks.find((item) => item.anchor === anchor);
  return block ? { index: block.index, textHash: sha256Hex(block.text) } : undefined;
};
const restoredAnchor = (
  blocks: SourceBlock[],
  position?: PortableIllustrationAnchor
): string | undefined => {
  if (!position || !Number.isSafeInteger(position.index) || position.index < 0) return;
  const block = blocks[position.index];
  return block && sha256Hex(block.text) === position.textHash ? block.anchor : undefined;
};

export type PortableIllustrationBinary = Omit<PortableIllustration, 'base64'> & {
  bytes: Buffer;
};

type IllustrationDescriptor = {
  meta: Omit<PortableIllustration, 'base64'>;
  hash: string;
  inlineBytes: Uint8Array | null;
};

function collectIllustrationDescriptors(
  store: Store,
  history: { revision: string }[],
  includeInlineBytes: boolean
): IllustrationDescriptor[] {
  const result: IllustrationDescriptor[] = [];
  for (const [entry, reference] of history.entries()) {
    const source = store.source(reference.revision);
    const blocks = splitSource(source);
    const presentation = illustrationPresentation(store, source.id);
    const translation = successfulTranslation(store, source);
    const rows = store.db
      .prepare(`SELECT j.id,j.source_hash,json_extract(j.input,'$.target') AS target,json_extract(j.input,'$.unplacedMoment') AS unplaced,i.position,i.mime,i.body,i.hash${includeInlineBytes ? ',b.bytes' : ''} FROM illustration_jobs j
      JOIN illustration_images i ON i.job_id=j.id JOIN image_blobs b ON b.hash=i.hash
      WHERE j.source_revision=? AND j.status='completed' ORDER BY j.created_at,j.id,i.position`)
      .all(source.id)
      .map((row) => ({
        row,
        target: row.target ? (JSON.parse(String(row.target)) as IllustrationTarget) : undefined,
      }));
    const visible = new Map<string, string>();
    for (const { row, target } of rows) {
      visible.set(target?.id ?? String(row.id), String(row.id));
    }
    for (const { row, target: originalTarget } of rows) {
      const key = originalTarget?.id ?? String(row.id);
      const detached = presentation?.detached?.[key];
      const selected = presentation?.targets[key] ?? detached;
      if ((selected ? selected.displayedJobId : visible.get(key)) !== row.id) continue;
      const target = selected?.placedTarget ?? originalTarget;
      const unplaced: PortableIllustration['unplacedMoment'] = row.unplaced
        ? JSON.parse(String(row.unplaced))
        : undefined;
      const body = JSON.parse(String(row.body));
      const placementHash =
        detached?.sourceHash ??
        (selected?.placedTarget ? presentation!.sourceHash : String(row.source_hash));
      const stale = placementHash !== source.hash || (!target && !!unplaced);
      const start = target && !stale ? portableAnchor(blocks, target.startAnchor) : undefined;
      const end = target && !stale ? portableAnchor(blocks, target.endAnchor) : undefined;
      const mapped = target && presentation?.translation;
      const translatedAnchor =
        mapped && translation?.translationLayout?.textHash === mapped.target.textHash
          ? mapped.afterByTarget[target.id]
          : null;
      const after = translatedAnchor
        ? portableAnchor(translation!.translationLayout!.blocks, translatedAnchor)
        : undefined;
      result.push({
        hash: String(row.hash),
        inlineBytes: includeInlineBytes ? (row.bytes as Uint8Array | null) : null,
        meta: {
          entry,
          group: String(row.id),
          position: Number(row.position),
          mime: row.mime as 'image/webp',
          title: String(body.caption ?? ''),
          ...(body.width && body.height ? { width: body.width, height: body.height } : {}),
          ...(stale ? { stale: true, sourceHash: placementHash } : {}),
          ...(stale && (target || unplaced)
            ? {
                unplacedMoment: target
                  ? { focus: target.focus, visualBrief: target.visualBrief }
                  : unplaced,
              }
            : {}),
          ...(target && start && end
            ? {
                target: {
                  focus: target.focus,
                  ...(target.visualBrief ? { visualBrief: target.visualBrief } : {}),
                  ...(target.endExcerpt ? { endExcerpt: target.endExcerpt } : {}),
                  start,
                  end,
                  hero: presentation?.heroTargetId === target.id,
                },
              }
            : {}),
          ...(after && mapped ? { translation: { textHash: mapped.target.textHash, after } } : {}),
        },
      });
    }
  }
  return result;
}

export function captureIllustrations(
  store: Store,
  history: { revision: string }[],
  binary = false
): PortableIllustration[] {
  return collectIllustrationDescriptors(store, history, !binary).map(
    ({ meta, hash, inlineBytes }) => ({
      ...meta,
      base64: binary
        ? `archive:${hash}`
        : (
            readExternalBlob(store.db, hash, inlineBytes) ??
            (() => {
              throw new AppError(404, 'IMAGE_NOT_FOUND');
            })()
          ).toString('base64'),
    })
  );
}

export async function captureIllustrationsBinaryAsync(
  store: Store,
  history: { revision: string }[],
  concurrency = 4
): Promise<PortableIllustrationBinary[]> {
  const descriptors = collectIllustrationDescriptors(store, history, true);
  if (!descriptors.length) return [];
  const uniqueBlobs = new Map<string, Uint8Array | null>();
  for (const descriptor of descriptors) {
    if (!uniqueBlobs.has(descriptor.hash)) {
      uniqueBlobs.set(descriptor.hash, descriptor.inlineBytes);
    }
  }
  const uniqueEntries = [...uniqueBlobs.entries()];
  const loaded = new Map<string, Buffer>();
  const workerCount = Math.max(1, Math.min(concurrency, uniqueEntries.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < uniqueEntries.length) {
        const current = uniqueEntries[cursor++]!;
        const bytes = await readExternalBlobAsync(store.db, current[0], current[1]);
        if (!bytes) throw new AppError(404, 'IMAGE_NOT_FOUND');
        loaded.set(current[0], bytes);
      }
    })
  );
  return descriptors.map(({ meta, hash }) => ({
    ...meta,
    bytes: loaded.get(hash)!,
  }));
}

export function restoreIllustrations(
  store: Store,
  history: { revision: string }[],
  images: PortableIllustration[],
  readBinary?: (reference: string) => Buffer
): void {
  const groups = new Map<string, PortableIllustration[]>();
  for (const [index, image] of images.entries()) {
    if (
      !Number.isSafeInteger(image.entry) ||
      image.entry < 0 ||
      !history[image.entry] ||
      typeof image.title !== 'string'
    )
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
    const key = `${image.entry}:${image.group ?? `legacy-${index}`}`;
    const list = groups.get(key) ?? [];
    list.push(image);
    groups.set(key, list);
  }
  const restoredTargets = new Map<string, IllustrationTarget[]>();
  for (const group of groups.values()) {
    group.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const first = group[0];
    const source = store.source(history[first.entry].revision);
    const blocks = splitSource(source);
    const startAnchor = restoredAnchor(blocks, first.target?.start);
    const endAnchor = restoredAnchor(blocks, first.target?.end);
    const unplaced = first.stale && first.unplacedMoment;
    const target: IllustrationTarget | undefined =
      !first.stale &&
      first.target &&
      typeof first.target.focus === 'string' &&
      startAnchor &&
      endAnchor &&
      first.target.start.index <= first.target.end.index
        ? {
            id: randomUUID(),
            order: first.target.end.index,
            focus: first.target.focus,
            visualBrief:
              typeof first.target.visualBrief === 'string'
                ? first.target.visualBrief
                : first.target.focus,
            startAnchor,
            endAnchor,
            ...(typeof first.target.endExcerpt === 'string' && first.target.endExcerpt.trim()
              ? { endExcerpt: first.target.endExcerpt.trim() }
              : {}),
          }
        : undefined;
    const sourceHash =
      first.stale &&
      typeof first.sourceHash === 'string' &&
      /^[a-f0-9]{64}$/u.test(first.sourceHash)
        ? first.sourceHash
        : source.hash;
    const id = randomUUID(),
      time = new Date().toISOString();
    store.db
      .prepare(`INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,attempt,input,created_at,updated_at)
      VALUES(?,?,?,?,'manual','completed',1,1,?,?,?)`)
      .run(
        id,
        source.chatId,
        source.id,
        sourceHash,
        JSON.stringify({
          version: 1,
          task: 'render',
          generator: 'none',
          settingsRevision: 1,
          styleGuidance: '',
          maxAutoRetries: 0,
          ...(unplaced &&
          typeof unplaced.focus === 'string' &&
          typeof unplaced.visualBrief === 'string'
            ? { unplacedMoment: { focus: unplaced.focus, visualBrief: unplaced.visualBrief } }
            : {}),
          ...(target ? { target } : {}),
        }),
        time,
        time
      );
    for (const [position, image] of group.entries()) {
      const bytes = readBinary ? readBinary(image.base64) : Buffer.from(image.base64, 'base64');
      const imageHash = sha256Hex(bytes);
      storeImage(store.db, { hash: imageHash, mime: image.mime, bytes });
      store.db
        .prepare(
          'INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at) VALUES(?,?,?,?,?,?,?,?)'
        )
        .run(
          randomUUID(),
          id,
          source.chatId,
          position,
          image.mime,
          imageHash,
          JSON.stringify({
            caption: image.title,
            ...(image.width && image.height ? { width: image.width, height: image.height } : {}),
          }),
          time
        );
    }
    if (!target) continue;
    const presentation =
      illustrationPresentation(store, source.id, source.hash) ??
      newIllustrationPresentation(source.hash);
    presentation.targets[target.id] = { latestRequestedJobId: id, displayedJobId: id };
    if (first.target?.hero && !presentation.heroTargetId) presentation.heroTargetId = target.id;
    const targets = restoredTargets.get(source.id) ?? [];
    targets.push(target);
    restoredTargets.set(source.id, targets);
    const translation = successfulTranslation(store, source);
    const after =
      first.translation && translation?.translationLayout?.textHash === first.translation.textHash
        ? restoredAnchor(translation.translationLayout.blocks, first.translation.after)
        : undefined;
    if (after && translation?.translationLayout) {
      presentation.translation ??= {
        target: {
          mode: 'translation',
          textHash: translation.translationLayout.textHash,
          translationJobId: translation.id,
          translationRevision: translation.revision ?? 1,
        },
        targetSetHash: '',
        afterByTarget: {},
      };
      presentation.translation.afterByTarget[target.id] = after;
    }
    saveIllustrationPresentation(store, source.id, presentation);
  }
  for (const [sourceId, targets] of restoredTargets) {
    const presentation = illustrationPresentation(store, sourceId)!;
    if (!presentation.translation) continue;
    presentation.translation.targetSetHash = illustrationTargetSet(targets).hash;
    for (const target of targets) presentation.translation.afterByTarget[target.id] ??= null;
    saveIllustrationPresentation(store, sourceId, presentation);
  }
}
