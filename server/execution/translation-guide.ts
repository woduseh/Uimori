import {
  mergeTranslationGuides,
  readNativeTranslationGuide,
  validateTranslationGuide,
  type BotTranslationGuide,
  type TranslationGuideEntry,
} from '../../core/translation-guide.js';
import { resolvePackageModules } from '../library/package-features.js';
import type { Store } from '../store.js';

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
        guide: validateTranslationGuide(readNativeTranslationGuide(pkg.nativeRisu)),
      },
    ];
  });
  return mergeTranslationGuides({ id: bot.id, title: bot.title, revision: bot.revision }, entries);
}
