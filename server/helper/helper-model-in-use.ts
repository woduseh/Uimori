import {
  illustrationSettings,
  resolveIllustrationPromptModel,
} from '../illustration/illustration-settings.js';
import { managementImpact } from '../providers/provider-management.js';
import type { Store } from '../store.js';

const globalRoleSettings: Record<string, string> = {
  main: 'global.mainModel',
  translation: 'global.translationModel',
  title: 'global.titleModel',
  selectionRevision: 'global.selectionRevisionModel',
  illustrationPrompt: 'global.illustrationPromptModel',
  context: 'global.contextModel',
  script: 'global.scriptModel',
};

export function modelInUse(store: Store, modelId: string): string | null {
  if (!store.product.isLive('model', modelId)) return null;
  const impact = managementImpact(store.product, 'model', modelId);
  const settings = illustrationSettings(store);
  const illustration = [
    settings.codex.model,
    resolveIllustrationPromptModel(store, settings),
    settings.storyboardFallbackModel,
    settings.codex.promptModel,
    settings.comfyui.promptModel,
    settings.novelai.promptModel,
  ].some((ref) => ref?.id === modelId);
  const roles = impact.globalRoles
    .filter((role) => role !== 'inputSuggestion')
    .map((role) => globalRoleSettings[role] ?? role);
  const parts = [
    ...(roles.length
      ? [`it is chosen for ${roles.join(', ')}; change that with settings_manage action=update`]
      : []),
    ...(impact.globalRoles.includes('inputSuggestion')
      ? ['the next input suggestion settings use it; change that in the app settings']
      : []),
    ...(!impact.globalRoles.length && impact.profileCount
      ? [
          `chats use it as their pinned model: ${impact.profiles
            .slice(0, 5)
            .map((profile) => `${profile.title} (${profile.chatId})`)
            .join(', ')}${impact.profileCount > 5 ? ` and ${impact.profileCount - 5} more` : ''}`,
        ]
      : []),
    ...(illustration ? ['the illustration settings use it; change that in the app settings'] : []),
  ];
  return parts.length ? `${parts.join('. ')}.` : null;
}
