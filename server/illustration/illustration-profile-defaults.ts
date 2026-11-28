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
    if (attachment.role !== 'bot' && attachment.role !== 'persona') return [];
    const pkg = resolved.packages?.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
    if (!pkg) return [];
    const native = pkg.nativeRisu;
    const document = Object.keys(native.card).length ? native.card : (native.module ?? {});
    return readIllustrationAppearanceProfiles(document).map(
      ({ id, name, appearance, referenceImageId, outfits, activeOutfitId }) => ({
        id: `default:${createHash('sha256').update(`${attachment.id}:${attachment.role}:${id}`).digest('hex')}`,
        name,
        appearance,
        ...(referenceImageId && pkg.images?.some((image) => image.id === referenceImageId)
          ? { referenceRef: `package:${pkg.id}:${attachment.role}:${referenceImageId}` }
          : {}),
        ...(outfits?.length ? { outfits } : {}),
        ...(activeOutfitId ? { activeOutfitId } : {}),
      })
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
