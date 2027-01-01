import type { ChatCopyState } from '../../core/chat-backup.js';
import { MAX_ILLUSTRATION_DIRECT_REFERENCES } from '#contracts';
import {
  MAX_ILLUSTRATION_BACKUP_IMAGES,
  MAX_ILLUSTRATION_PROFILES,
} from '../../core/illustration-profiles.js';
import type { Store } from '../store.js';
import { readImage } from './image-storage.js';
import { illustrationReferences, updateIllustrationReferences } from './illustration-settings.js';
import { fields, record, text } from '../request-validation.js';
import { AppError } from '../app-errors.js';

type PortableReferences = NonNullable<ChatCopyState['illustrationReferences']>;

export function captureIllustrationReferences(
  store: Store,
  chatId: string,
  binary: boolean
): PortableReferences | undefined {
  const { references, chatCharacterProfiles: characterProfiles } = illustrationReferences(
    store,
    chatId
  );
  if (!references.length && !characterProfiles.length) return undefined;
  const used = new Set([
    ...references.map((item) => item.ref),
    ...characterProfiles.flatMap((item) => [
      ...(item.referenceRef ? [item.referenceRef] : []),
      ...(item.outfits?.flatMap((slot) => (slot.referenceRef ? [slot.referenceRef] : [])) ?? []),
    ]),
  ]);
  const images = store.assets
    .list(chatId)
    .filter((item) => used.has(item.id))
    .map((item) => ({
      ref: item.id,
      title: item.title,
      description: item.description,
      allowedUse: item.allowedUse,
      mime: item.mime,
      base64: binary
        ? `archive:${item.hash}`
        : readImage(store.db, item.hash).bytes.toString('base64'),
    }));
  return { references, characterProfiles, images };
}

export function remapIllustrationPackageReferences(
  copy: PortableReferences,
  remap: Map<string, string>
): void {
  const ref = (value: string) => {
    const match = /^package:(.+):(bot|persona|module):([^:]+)$/u.exec(value);
    if (!match) return value;
    const nextId = remap.get(match[1]);
    return nextId ? `package:${nextId}:${match[2]}:${match[3]}` : value;
  };
  copy.references = copy.references.map((item) => ({ ...item, ref: ref(item.ref) }));
  copy.characterProfiles = copy.characterProfiles.map((item) => ({
    ...item,
    ...(item.referenceRef ? { referenceRef: ref(item.referenceRef) } : {}),
    ...(item.outfits?.length
      ? {
          outfits: item.outfits.map((slot) => ({
            ...slot,
            ...(slot.referenceRef ? { referenceRef: ref(slot.referenceRef) } : {}),
          })),
        }
      : {}),
  }));
}

export function checkedPortableIllustrationReferences(value: unknown): PortableReferences {
  const body = record(value);
  fields(body, ['references', 'characterProfiles', 'images']);
  if (
    !Array.isArray(body.references) ||
    body.references.length > MAX_ILLUSTRATION_DIRECT_REFERENCES ||
    !Array.isArray(body.characterProfiles) ||
    body.characterProfiles.length > MAX_ILLUSTRATION_PROFILES ||
    !Array.isArray(body.images) ||
    body.images.length > MAX_ILLUSTRATION_BACKUP_IMAGES
  )
    throw new AppError(400, 'CHAT_BACKUP_INVALID');
  const used = new Set<string>();
  for (const raw of body.references) used.add(text(record(raw).ref, 'reference', 300));
  for (const raw of body.characterProfiles) {
    const profile = record(raw);
    if (profile.referenceRef !== undefined)
      used.add(text(profile.referenceRef, 'character reference', 300));
    if (Array.isArray(profile.outfits)) {
      for (const rawSlot of profile.outfits) {
        const slot = record(rawSlot);
        if (slot.referenceRef !== undefined)
          used.add(text(slot.referenceRef, 'outfit reference', 300));
      }
    }
  }
  const seen = new Set<string>();
  for (const raw of body.images) {
    const image = record(raw);
    fields(image, [
      'ref',
      'title',
      'description',
      'actor',
      'outfit',
      'location',
      'allowedUse',
      'mime',
      'base64',
    ]);
    const ref = text(image.ref, 'reference', 300);
    if (!used.has(ref) || seen.has(ref)) throw new AppError(400, 'CHAT_BACKUP_INVALID');
    seen.add(ref);
    text(image.title, 'image title', 200);
    text(image.description, 'image description', 2000, true);
    if (image.actor !== undefined) text(image.actor, 'image actor', 200, true);
    if (image.outfit !== undefined) text(image.outfit, 'image outfit', 200, true);
    if (image.location !== undefined) text(image.location, 'image location', 200, true);
    text(image.mime, 'image mime', 100);
    text(image.base64, 'image bytes', 90 * 1024 * 1024);
    if (!['profile', 'inline', 'both'].includes(image.allowedUse))
      throw new AppError(400, 'CHAT_BACKUP_INVALID');
  }
  return body as PortableReferences;
}

export function restoreIllustrationReferences(
  store: Store,
  chatId: string,
  raw: unknown,
  readBinary?: (reference: string) => Buffer
): void {
  const copy = checkedPortableIllustrationReferences(raw);
  const remap = new Map<string, string>();
  for (const image of copy.images) {
    const { ref, actor, outfit, location, ...asset } = image;
    const base64 = image.base64.startsWith('archive:')
      ? readBinary?.(image.base64).toString('base64')
      : image.base64;
    if (!base64) throw new AppError(400, 'CHAT_BACKUP_INVALID');
    const created = store.assets.create(chatId, {
      ...asset,
      ...(actor ? { actor } : {}),
      ...(outfit ? { outfit } : {}),
      ...(location ? { location } : {}),
      base64,
    });
    remap.set(ref, created.id);
  }
  updateIllustrationReferences(
    store,
    chatId,
    {
      expectedRevision: 0,
      references: copy.references.map((item) => ({
        ...item,
        ref: remap.get(item.ref) ?? item.ref,
      })),
      characterProfiles: copy.characterProfiles.map((item) => ({
        ...item,
        ...(item.referenceRef
          ? { referenceRef: remap.get(item.referenceRef) ?? item.referenceRef }
          : {}),
        ...(item.outfits?.length
          ? {
              outfits: item.outfits.map((slot) => ({
                ...slot,
                ...(slot.referenceRef
                  ? { referenceRef: remap.get(slot.referenceRef) ?? slot.referenceRef }
                  : {}),
              })),
            }
          : {}),
      })),
    },
    { allowUnavailableReferences: true }
  );
}
