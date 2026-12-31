import { promptWorkspace } from '../library/prompt-workspace.js';
import { inputSuggestionSettings } from '../chat/input-suggestion-settings.js';
import { workspaceModelRef, type ModelRef } from '../../core/product.js';
import type { ProductStore } from '../library/product-store.js';

type ReferencingProfile = { chatId: string; title: string; roles: string[] };
export type ManagementImpact = {
  kind: 'connection' | 'model';
  id: string;
  globalRoles: string[];
  profileCount: number;
  modelCount: number;
  profiles: ReferencingProfile[];
  effects: { editing: string; disabling: string };
};

export function managementImpact(
  store: ProductStore,
  kind: 'connection' | 'model',
  id: string
): ManagementImpact {
  store.stored(kind, id);
  const matches = (ref: ModelRef | null | undefined) => {
    if (!ref) return false;
    if (kind === 'model') return ref.id === id;
    return store.stored('model', ref.id).connectionId === id;
  };
  const workspace = promptWorkspace(store.store);
  const suggestionSettings = inputSuggestionSettings(store.db);
  const globalRoles = Object.entries({
    ...workspace.modelRoutes,
    title: workspaceModelRef(workspace, 'title'),
    inputSuggestion: suggestionSettings.modelSource === 'custom' ? suggestionSettings.model : null,
    selectionRevision: workspaceModelRef(workspace, 'selectionRevision'),
    illustrationPrompt: workspaceModelRef(workspace, 'illustrationPrompt'),
    context: workspaceModelRef(workspace, 'context'),
    script: workspace.scriptModel ?? null,
  })
    .filter(([, ref]) => matches(ref))
    .map(([role]) => role);
  const chats = store.db
    .prepare(`SELECT c.id AS chatId,c.title,
    json_extract(p.body,'$.pinned.mainModel') AS mainModel
    FROM chats c LEFT JOIN profiles p ON p.chat_id=c.id ORDER BY c.id`)
    .all() as {
    chatId: string;
    title: string;
    mainModel: string | null;
  }[];
  const profiles: ReferencingProfile[] = [];
  for (const chat of chats) {
    const roles = globalRoles.filter((role) => role !== 'main' || !chat.mainModel);
    if (chat.mainModel && matches(JSON.parse(chat.mainModel) as ModelRef)) roles.push('main');
    if (roles.length) profiles.push({ chatId: chat.chatId, title: chat.title, roles });
  }
  const count = (query: string, ...params: string[]) =>
    Number((store.db.prepare(query).get(...params) as { count: number }).count);
  const modelCount =
    kind === 'model'
      ? 1
      : count(
          "SELECT COUNT(*) AS count FROM provider_settings WHERE kind='model' AND json_extract(body,'$.connectionId')=?",
          id
        );
  return {
    kind,
    id,
    globalRoles,
    profileCount: profiles.length,
    modelCount,
    profiles,
    effects: {
      editing:
        '저장한 변경은 다음 생성부터 적용돼요. 진행 중인 생성과 과거 결과는 당시 설정을 유지해요.',
      disabling:
        kind === 'connection'
          ? '연결 비활성화나 권한 변경은 다음 호출의 권한 검사에서 차단돼요.'
          : '모델 비활성화는 새 생성에서 차단돼요.',
    },
  };
}
