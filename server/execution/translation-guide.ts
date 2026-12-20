import {
  contentExplicitTranslationGuide,
  isLegacyRisuContent,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import { projectEntitiesToTranslationGuide } from '../../core/entity-projection.js';
import {
  emptyTranslationGuide,
  hasTranslationGuideContent,
  mergeTranslationGuides,
  readNativeTranslationGuide,
  resolveContentTranslationGuide,
  validateTranslationGuide,
  type BotTranslationGuide,
  type TranslationGuide,
  type TranslationGuideEntry,
} from '../../core/translation-guide.js';
import { resolvePackageModules } from '../library/package-features.js';
import { resolveVisibleContextForChat } from '../story/narrative-context.js';
import type { Store } from '../store.js';

function readExplicitGuideForContent(content: LibraryContent): TranslationGuide {
  const nativeGuide = contentExplicitTranslationGuide(content);
  if (nativeGuide) return validateTranslationGuide(nativeGuide);
  if (isLegacyRisuContent(content) && content.package?.nativeRisu) {
    return validateTranslationGuide(readNativeTranslationGuide(content.package.nativeRisu));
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
  const visibleCtx = resolveVisibleContextForChat(store, chatId, 'translator');
  const projectedEntityGuide = visibleCtx
    ? projectEntitiesToTranslationGuide(visibleCtx.visible)
    : emptyTranslationGuide();

  if (isNativeWorkContent(bot)) {
    const nonBotRoots = rawAttachments.filter(
      (item) => !(item.role === 'bot' && item.id === bot.id)
    );
    const resolved = resolvePackageModules(
      store.product,
      [{ id: bot.id, revision: bot.revision, role: 'bot' as const }, ...nonBotRoots],
      { latest: true }
    );
    const entries: TranslationGuideEntry[] = [];
    const explicitWorkGuide = validateTranslationGuide({
      instructions: bot.work.translationInstructionsMd ?? '',
      terms: bot.work.extraTranslationTerms ?? [],
    });
    const botGuide = resolveContentTranslationGuide({
      projectedEntityGuide,
      explicitContentGuide: explicitWorkGuide,
    });
    if (hasTranslationGuideContent(botGuide)) {
      entries.push({
        role: 'bot',
        id: bot.id,
        title: bot.title,
        revision: bot.revision,
        guide: botGuide,
      });
    }
    for (const attachment of resolved.attachments) {
      if (attachment.role === 'bot' && attachment.id === bot.id) continue;
      const attachedContent = store.product.stored('content', attachment.id, attachment.revision);
      const guide = readExplicitGuideForContent(attachedContent);
      entries.push({
        role: attachment.role,
        id: attachedContent.id,
        title: attachedContent.title,
        revision: attachedContent.revision,
        guide,
      });
    }
    return mergeTranslationGuides(
      { id: bot.id, title: bot.title, revision: bot.revision },
      entries
    );
  }

  const roots = rawAttachments.some((item) => item.role === 'bot' && item.id === bot.id)
    ? rawAttachments
    : [{ id: bot.id, revision: bot.revision, role: 'bot' as const }, ...rawAttachments];
  const resolved = resolvePackageModules(store.product, roots, { latest: true });
  const entries: TranslationGuideEntry[] = resolved.attachments.flatMap((attachment) => {
    const attachedContent = store.product.stored('content', attachment.id, attachment.revision);
    const explicitContentGuide = readExplicitGuideForContent(attachedContent);
    const guide =
      attachment.role === 'bot' &&
      attachedContent.id === bot.id &&
      hasTranslationGuideContent(projectedEntityGuide)
        ? resolveContentTranslationGuide({ projectedEntityGuide, explicitContentGuide })
        : explicitContentGuide;
    return [
      {
        role: attachment.role,
        id: attachedContent.id,
        title: attachedContent.title,
        revision: attachedContent.revision,
        guide,
      },
    ];
  });
  return mergeTranslationGuides({ id: bot.id, title: bot.title, revision: bot.revision }, entries);
}
