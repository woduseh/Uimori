import type { RisuContent } from '../../core/risu-content.js';
import {
  emptyTranslationGuide,
  mergeTranslationGuides,
  translationGuideValue,
  validateTranslationGuide,
  type BotTranslationGuide,
  type TranslationGuide,
  type TranslationGuideEntry,
} from '../../core/translation-guide.js';
import { resolvePackageModules } from '../library/package-features.js';
import type { Store } from '../store.js';

function packageTranslationGuide(pkg: RisuContent): TranslationGuide {
  const native = pkg.nativeRisu;
  const primary = Object.keys(native.card).length ? native.card : (native.module ?? {});
  const primaryValue = translationGuideValue(primary);
  if (primaryValue !== undefined) return validateTranslationGuide(primaryValue);
  if (primary !== native.module && native.module) {
    const fallbackValue = translationGuideValue(native.module);
    if (fallbackValue !== undefined) return validateTranslationGuide(fallbackValue);
  }
  return emptyTranslationGuide();
}

export function currentChatTranslationGuide(
  store: Store,
  chatId: string
): BotTranslationGuide | null {
  const botId = store.chat(chatId).botId;
  const bot = store.product.stored('content', botId);
  const profile = store.product.profile(chatId);
  const rawAttachments = profile.packageAttachments ?? [];
  const roots = rawAttachments.some((item) => item.role === 'bot' && item.id === bot.id)
    ? rawAttachments
    : [{ id: bot.id, revision: bot.revision, role: 'bot' as const }, ...rawAttachments];
  const resolved = resolvePackageModules(store.product, roots, { latest: true });
  const entries: TranslationGuideEntry[] = resolved.attachments.flatMap((attachment) => {
    const pkg = resolved.packages.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
    if (!pkg) return [];
    return [
      {
        role: attachment.role,
        id: pkg.id,
        title: pkg.title,
        revision: pkg.revision,
        guide: packageTranslationGuide(pkg),
      },
    ];
  });
  return mergeTranslationGuides({ id: bot.id, title: bot.title, revision: bot.revision }, entries);
}
