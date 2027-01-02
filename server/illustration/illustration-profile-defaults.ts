import { createHash } from 'node:crypto';
import {
  contentExplicitAppearanceProfiles,
  contentImages,
  isLegacyRisuContent,
} from '../../core/content-model.js';
import { projectEntitiesToIllustrationProfiles } from '../../core/entity-projection.js';
import type { IllustrationCharacterProfile } from '../../core/illustration.js';
import {
  inheritIllustrationProfiles,
  readIllustrationAppearanceProfiles,
  type IllustrationAppearanceProfile,
} from '../../core/illustration-profiles.js';
import { resolveWorkStateAtRevision } from '../chat/scene-tree.js';
import { resolvePackageProfile } from '../library/package-features.js';
import { resolveVisibleContextForChat } from '../story/narrative-context.js';
import { resolveOutfitMapForVisibleEntities } from '../story/outfit-state.js';
import type { Store } from '../store.js';

export function defaultIllustrationProfiles(
  store: Store,
  chatId: string,
  throughSourceId?: string | null
): IllustrationCharacterProfile[] {
  const resolved = resolvePackageProfile(store.product, store.profiles.get(chatId));
  const cardProfiles = (resolved.packageAttachments ?? []).flatMap((attachment) => {
    if (attachment.role !== 'bot' && attachment.role !== 'persona' && attachment.role !== 'module')
      return [];
    const pkg = resolved.packages?.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
    if (!pkg) return [];
    let rawProfiles: IllustrationAppearanceProfile[];
    const native = pkg.nativeRisu;
    if (native) {
      const document = Object.keys(native.card).length ? native.card : (native.module ?? {});
      rawProfiles = readIllustrationAppearanceProfiles(document);
    } else {
      const content = store.product.stored('content', attachment.id, attachment.revision);
      rawProfiles = isLegacyRisuContent(content)
        ? []
        : (contentExplicitAppearanceProfiles(content) ?? []);
    }
    if (!rawProfiles.length) return [];
    const resolvePkgImage = (imageId?: string): string | undefined => {
      if (!imageId) return undefined;
      const resolvedId = pkg.images?.some((image) => image.id === imageId)
        ? imageId
        : (native?.assets.find(
            (asset) =>
              asset.name === imageId && pkg.images?.some((image) => image.id === asset.imageId)
          )?.imageId ?? pkg.images?.find((image) => image.title === imageId)?.id);
      return resolvedId ? `package:${pkg.id}:${attachment.role}:${resolvedId}` : undefined;
    };
    return rawProfiles.map(
      ({
        id,
        name,
        gender,
        appearance,
        referenceImageId,
        referenceCrop,
        outfits,
        activeOutfitId,
      }) => {
        const referenceRef = resolvePkgImage(referenceImageId);
        const resolvedOutfits = outfits?.map((slot) => {
          const outfitRef = slot.referenceRef ?? resolvePkgImage(slot.referenceImageId);
          return {
            id: slot.id,
            label: slot.label,
            prompt: slot.prompt,
            ...(outfitRef ? { referenceRef: outfitRef } : {}),
            ...(outfitRef && slot.referenceCrop ? { referenceCrop: slot.referenceCrop } : {}),
          };
        });
        return {
          id: `default:${createHash('sha256').update(`${attachment.id}:${attachment.role}:${id}`).digest('hex')}`,
          name,
          ...(gender ? { gender } : {}),
          appearance,
          ...(referenceRef ? { referenceRef } : {}),
          ...(referenceRef && referenceCrop ? { referenceCrop } : {}),
          ...(resolvedOutfits?.length ? { outfits: resolvedOutfits } : {}),
          ...(activeOutfitId ? { activeOutfitId } : {}),
        };
      }
    );
  });

  const visibleCtx = resolveVisibleContextForChat(
    store,
    chatId,
    'illustrator',
    throughSourceId !== undefined ? { throughSourceId } : undefined
  );
  if (!visibleCtx) return cardProfiles;
  const effectiveThroughId =
    throughSourceId !== undefined ? throughSourceId : store.chat(chatId).headRevision;
  const branchWorkState = resolveWorkStateAtRevision(store, chatId, effectiveThroughId).values;
  const { stateOutfitByEntity } = resolveOutfitMapForVisibleEntities(
    branchWorkState.outfits,
    visibleCtx.visible.entities
  );
  const entityProfiles = projectEntitiesToIllustrationProfiles(
    visibleCtx.visible,
    visibleCtx.bot.id,
    contentImages(visibleCtx.bot),
    { activeOutfitByEntity: stateOutfitByEntity }
  );
  if (!entityProfiles.length) return cardProfiles;
  const normalizeName = (value: string) =>
    value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
  const cardNames = new Set(cardProfiles.map((profile) => normalizeName(profile.name)));
  const nonCollidingEntityProfiles = entityProfiles.filter(
    (profile) => !cardNames.has(normalizeName(profile.name))
  );
  return inheritIllustrationProfiles(nonCollidingEntityProfiles, cardProfiles);
}
export { inheritIllustrationProfiles };

export function redrawIllustrationCanon(
  canon: { name: string; appearance: string }[] | undefined,
  profiles: IllustrationCharacterProfile[]
): { name: string; appearance: string }[] | undefined {
  if (!canon?.length) return undefined;
  const key = (name: string) => name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
  const authored = new Map(
    profiles.map(({ name, appearance }) => [key(name), { name, appearance }])
  );
  return canon.map((identity) => authored.get(key(identity.name)) ?? identity);
}
