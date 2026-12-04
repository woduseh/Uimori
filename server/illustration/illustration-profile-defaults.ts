import { createHash } from 'node:crypto';
import type { IllustrationCharacterProfile } from '../../core/illustration.js';
import { readIllustrationAppearanceProfiles } from '../../core/illustration-profiles.js';
import { resolvePackageProfile } from '../library/package-features.js';
import type { Store } from '../store.js';

export function defaultIllustrationProfiles(
  store: Store,
  chatId: string
): IllustrationCharacterProfile[] {
  const resolved = resolvePackageProfile(store.product, store.product.profile(chatId));
  return (resolved.packageAttachments ?? []).flatMap((attachment) => {
    if (attachment.role !== 'bot' && attachment.role !== 'persona' && attachment.role !== 'module')
      return [];
    const pkg = resolved.packages?.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
    if (!pkg) return [];
    const native = pkg.nativeRisu;
    const document = Object.keys(native.card).length ? native.card : (native.module ?? {});
    const resolvePkgImage = (imageId?: string): string | undefined => {
      if (!imageId) return undefined;
      const resolvedId = pkg.images?.some((image) => image.id === imageId)
        ? imageId
        : (native.assets.find(
            (asset) =>
              asset.name === imageId && pkg.images?.some((image) => image.id === asset.imageId)
          )?.imageId ?? pkg.images?.find((image) => image.title === imageId)?.id);
      return resolvedId ? `package:${pkg.id}:${attachment.role}:${resolvedId}` : undefined;
    };
    return readIllustrationAppearanceProfiles(document).map(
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
            ...(slot.parts ? { parts: slot.parts } : {}),
            ...(outfitRef ? { referenceRef: outfitRef } : {}),
            ...(slot.referenceCrop ? { referenceCrop: slot.referenceCrop } : {}),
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
}
export { inheritIllustrationProfiles } from '../../core/illustration-profiles.js';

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
