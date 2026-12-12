import { illustrationEndpoints } from '#contracts';
import type { IllustrationDirectingMode } from '../../../core/illustration-compiler.js';
import {
  emptyIllustrationPreset,
  ILLUSTRATION_PRESET_GENERATORS,
  type IllustrationPreset,
  type IllustrationPresetCatalog,
  type IllustrationPresetDefinition,
  type IllustrationPresetFolder,
  type IllustrationPresetGenerator,
  type IllustrationPresetPreferences,
  type ResolvedIllustrationPreset,
} from '../../../core/illustration-presets.js';
import {
  PACKAGE_IMAGE_THUMBNAIL_WIDTH,
  type PackageImageThumbnailWidth,
  packageImageBlobUrl,
  packageImageThumbnailUrl,
} from '../../../core/package-images.js';
import type { IllustrationSettingsView } from '../../../core/illustration.js';
import type { Library } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { illustrationPresetTitle } from '../library/builtin-labels.js';
import { tryParseJson } from '../../lib/json.js';
import { isModelSelectable } from '../providers/model-selection.js';
import {
  readPresentationSetting,
  removePresentationSetting,
  writePresentationSetting,
} from '../../lib/presentation-settings.js';
import { storageKeys } from '../../lib/storage-keys.js';

export type IllustrationPresetGroupMode = 'folders' | 'generator' | 'flat';
export type IllustrationPresetGeneratorFilter = 'all' | IllustrationPresetGenerator;

export type IllustrationPresetOrganizationAction =
  | { action: 'reorder-presets'; presetOrder: string[] }
  | { action: 'toggle-pin'; presetId: string; pinned: boolean }
  | { action: 'create-folder'; title: string }
  | { action: 'rename-folder'; folderId: string; title: string }
  | { action: 'reorder-folders'; folderIds: string[] }
  | { action: 'delete-folder'; folderId: string }
  | {
      action: 'move-preset';
      presetId: string;
      folderId: string | null;
      presetOrder?: string[];
    }
  | { action: 'set-builtin-hidden'; hidden: boolean }
  | { action: 'reset-order' }
  | { action: 'set-preview'; presetId: string; imageHash: string | null };

export function presetPreviewOriginalUrl(hash: string | null | undefined): string | null {
  return hash ? packageImageBlobUrl(hash) : null;
}

export function presetPreviewThumbnailUrl(
  hash: string | null | undefined,
  width: PackageImageThumbnailWidth = PACKAGE_IMAGE_THUMBNAIL_WIDTH
): string | null {
  return hash ? packageImageThumbnailUrl(packageImageBlobUrl(hash), width) : null;
}

export function postIllustrationPresetOrganization(input: IllustrationPresetOrganizationAction) {
  return callEndpoint(illustrationEndpoints.organizePresets, input) as unknown as Promise<{
    preferences: IllustrationPresetPreferences;
    folder?: IllustrationPresetFolder;
  }>;
}

export const ILLUSTRATION_GENERATOR_META: Record<
  IllustrationPresetGenerator,
  {
    label: string;
    shortLabel: string;
    subtitle: string;
    searchAliases: string;
  }
> = {
  novelai: {
    label: 'NovelAI',
    shortLabel: 'NAI',
    subtitle: 'Persistent API 토큰',
    searchAliases: 'novelai nai 노벨ai 노벨에이아이',
  },
  comfyui: {
    label: 'ComfyUI',
    shortLabel: 'ComfyUI',
    subtitle: '원격 PC 워크플로',
    searchAliases: 'comfyui comfy 컴피 컴피ui 워크플로',
  },
  codex: {
    label: 'Codex (GPT)',
    shortLabel: 'GPT',
    subtitle: 'ChatGPT 이미지 생성',
    searchAliases: 'codex gpt openai chatgpt 코덱스 지피티',
  },
};

export const DIRECTING_MODE_SHORT_LABELS: Record<IllustrationDirectingMode, string> = {
  standard: '표준',
  pov: '1인칭 POV',
  ensemble: '군상',
  comic: '만화',
};

export const SCOPE_SOURCE_LABELS: Record<ResolvedIllustrationPreset['source'], string> = {
  chat: '현재 채팅',
  bot: '현재 봇',
  global: '전체 기본값',
  fallback: '내장 기본',
  none: '미지정',
};

export function inheritedPresetSummary(inherited: ResolvedIllustrationPreset): string {
  if (!inherited.preset) return '상위 기본 프리셋 없음';
  const sourceLabel = SCOPE_SOURCE_LABELS[inherited.source];
  return `${sourceLabel}: ${illustrationPresetTitle(inherited.preset)} (${ILLUSTRATION_GENERATOR_META[inherited.preset.generator].shortLabel})`;
}

export type IllustrationPresetStarter = {
  id: string;
  label: string;
  generator: IllustrationPresetGenerator;
  build: () => IllustrationPresetDefinition;
};

export const ILLUSTRATION_PRESET_STARTERS: readonly IllustrationPresetStarter[] = [
  {
    id: 'novelai-v5',
    label: 'NovelAI V5',
    generator: 'novelai',
    build: () => ({
      ...emptyIllustrationPreset('새 NovelAI 화풍'),
      generator: 'novelai',
      description: '장면 구도에 맞춰 비율을 자동 선택하는 NovelAI V5 프리셋',
      novelai: {
        ...emptyIllustrationPreset().novelai,
        aspectMode: 'auto',
      },
    }),
  },
  {
    id: 'comfyui-workflow',
    label: 'ComfyUI 워크플로',
    generator: 'comfyui',
    build: () => ({
      ...emptyIllustrationPreset('새 ComfyUI 워크플로'),
      generator: 'comfyui',
      description: 'API 워크플로 JSON과 고정 프롬프트 슬롯을 사용하는 ComfyUI 프리셋',
      comfyui: {
        ...emptyIllustrationPreset().comfyui,
        aspectMode: 'fixed',
      },
    }),
  },
  {
    id: 'codex-gpt',
    label: 'Codex (GPT)',
    generator: 'codex',
    build: () => ({
      ...emptyIllustrationPreset('새 Codex (GPT) 화풍'),
      generator: 'codex',
      description: '자연어 화풍 지침으로 ChatGPT 이미지 생성을 사용하는 프리셋',
    }),
  },
];

export function presetSummaryMeta(
  preset: IllustrationPreset,
  folderTitle?: string | null
): { items: string[]; warning?: string } {
  const items: string[] = [ILLUSTRATION_GENERATOR_META[preset.generator].label];
  let warning: string | undefined;

  if (preset.generator === 'comfyui') {
    items.push(preset.comfyui.aspectMode === 'auto' ? '자동 비율' : '고정 크기');
    if (!preset.comfyui.workflow.trim()) warning = '워크플로 필요';
  } else if (preset.generator === 'novelai') {
    const overrideCount = Object.keys(preset.novelai.renderOverrides ?? {}).length;
    items.push(preset.novelai.aspectMode === 'auto' ? '자동 비율' : '고정 크기');
    if (overrideCount > 0) items.push(`렌더 덮어쓰기 ${overrideCount}개`);
  } else {
    items.push('공용 삽화 모델');
  }

  if (preset.directingMode && preset.directingMode !== 'standard') {
    items.push(DIRECTING_MODE_SHORT_LABELS[preset.directingMode]);
  }
  if (folderTitle) items.push(folderTitle);
  return { items, warning };
}

export function presetPreviewLine(preset: IllustrationPreset): string {
  const description = preset.description.trim();
  if (!preset.id.startsWith('builtin:') && description) return description;
  if (preset.id.startsWith('builtin:')) {
    return '추가 화풍 지침 없이 Codex로 장면과 캐릭터를 따라 그려요.';
  }
  const guidance = preset.styleGuidance.replace(/\s+/gu, ' ').trim();
  if (!guidance) return '';
  return guidance.length > 110 ? `${guidance.slice(0, 109)}…` : guidance;
}

function resolvedEnvironmentPromptModel(
  generator: IllustrationPresetGenerator,
  environment: IllustrationSettingsView
) {
  if (environment.promptModel !== undefined) return environment.promptModel;
  return (
    environment[generator].promptModel ??
    environment.novelai.promptModel ??
    environment.comfyui.promptModel ??
    environment.codex.promptModel ??
    null
  );
}

export function generatorEnvironmentStatus(
  generator: IllustrationPresetGenerator,
  library: Library | null | undefined,
  environment: IllustrationSettingsView | null | undefined
): { ready: boolean; note: string } {
  if (!environment || !library) return { ready: true, note: '' };
  const promptModelRef = resolvedEnvironmentPromptModel(generator, environment);
  const promptModel = library.models.find((item) => item.id === promptModelRef?.id);
  const promptReady =
    !!promptModel && isModelSelectable(promptModel, library.models, library.connections);

  if (generator === 'codex') {
    const model = library.models.find((item) => item.id === environment.codex.model?.id);
    const modelReady = !!model && isModelSelectable(model, library.models, library.connections);
    const connection = model && library.connections.find((item) => item.id === model.connectionId);
    if (!modelReady) return { ready: false, note: 'Codex 모델 미지정' };
    if (connection?.protocol !== 'codex-app-server-v1')
      return { ready: false, note: 'Codex 연결 필요' };
    if (!promptReady) return { ready: false, note: '프롬프트 모델 미지정' };
    return { ready: true, note: model.title };
  }
  if (generator === 'comfyui') {
    if (!environment.comfyui.baseUrl.trim()) return { ready: false, note: 'ComfyUI 주소 미입력' };
    if (!promptReady) return { ready: false, note: '프롬프트 모델 미지정' };
    return { ready: true, note: promptModel.title };
  }
  if (!environment.novelaiTokenConfigured) return { ready: false, note: 'API 토큰 미설정' };
  if (!promptReady) return { ready: false, note: '프롬프트 모델 미지정' };
  return { ready: true, note: environment.novelai.model };
}

export function presetReadinessMessage(
  preset: IllustrationPreset | null,
  library: Library | null | undefined,
  environment: IllustrationSettingsView | null | undefined
): string {
  if (!environment || !library) return '';
  if (!preset) return '적용된 삽화 프리셋이 없어요. 사용할 프리셋을 선택해 주세요.';
  const promptModelRef = resolvedEnvironmentPromptModel(preset.generator, environment);
  const promptModel = library.models.find((item) => item.id === promptModelRef?.id);
  const promptModelReady =
    !!promptModel && isModelSelectable(promptModel, library.models, library.connections);

  if (preset.generator === 'codex') {
    const model = library.models.find((item) => item.id === environment.codex.model?.id);
    const modelReady = !!model && isModelSelectable(model, library.models, library.connections);
    const codexConnection =
      model && library.connections.find((item) => item.id === model.connectionId);
    if (!modelReady) return '사용할 모델을 선택해 주세요.';
    if (codexConnection?.protocol !== 'codex-app-server-v1') return 'Codex 모델을 선택해 주세요.';
  }
  if (!promptModelReady) return '역할별 모델에서 삽화 프롬프트 모델을 선택해 주세요.';
  if (preset.generator === 'comfyui' && !environment.comfyui.baseUrl.trim())
    return 'ComfyUI 주소를 입력해 주세요.';
  if (preset.generator === 'comfyui' && !preset.comfyui.workflow.trim())
    return '프리셋에 ComfyUI 워크플로를 추가해 주세요.';
  if (preset.generator === 'novelai' && !environment.novelaiTokenConfigured)
    return 'NovelAI 생성 환경에 Persistent API 토큰을 저장해 주세요.';
  return '';
}

function matchesIllustrationPresetQuery(
  preset: IllustrationPreset,
  tokens: string[],
  folderTitle?: string
): boolean {
  if (!tokens.length) return true;
  const meta = ILLUSTRATION_GENERATOR_META[preset.generator];
  const haystack = [
    illustrationPresetTitle(preset),
    preset.description,
    folderTitle ?? '',
    meta.label,
    meta.shortLabel,
    meta.searchAliases,
    preset.directingMode ? DIRECTING_MODE_SHORT_LABELS[preset.directingMode] : '',
    preset.styleGuidance.slice(0, 600),
  ]
    .join(' ')
    .toLocaleLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function filterIllustrationPresets(
  presets: IllustrationPreset[],
  preferences: IllustrationPresetPreferences | undefined,
  {
    query,
    generatorFilter,
    folderFilter,
  }: {
    query: string;
    generatorFilter: IllustrationPresetGeneratorFilter;
    folderFilter: string;
  }
) {
  const generatorCounts = { novelai: 0, comfyui: 0, codex: 0 };
  const pinnedSet = new Set(preferences?.pinnedPresetIds);
  const folders = new Map(preferences?.folders.map((folder) => [folder.id, folder.title]));
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const folderCounts = { counts: {} as Record<string, number>, uncategorized: 0, pinned: 0 };
  const filtered = presets.filter((preset) => {
    generatorCounts[preset.generator] += 1;
    if (generatorFilter !== 'all' && preset.generator !== generatorFilter) return false;
    const pinned = pinnedSet.has(preset.id);
    const assigned = preferences?.presetFolders[preset.id];
    const folder = assigned && folders.has(assigned) ? assigned : null;
    if (pinned) folderCounts.pinned += 1;
    if (folder) folderCounts.counts[folder] = (folderCounts.counts[folder] ?? 0) + 1;
    else folderCounts.uncategorized += 1;
    if (
      folderFilter === 'pinned'
        ? !pinned
        : folderFilter !== 'all' && folderFilter !== (folder ?? 'uncategorized')
    )
      return false;
    return matchesIllustrationPresetQuery(preset, tokens, folder ? folders.get(folder) : undefined);
  });
  return { filtered, generatorCounts, folderCounts, pinnedSet };
}

export function hasIllustrationPresetFolder(
  preferences: IllustrationPresetPreferences,
  filter: string
) {
  if (filter === 'all') return true;
  if (filter === 'pinned') return preferences.pinnedPresetIds.length > 0;
  if (filter === 'uncategorized') return preferences.folders.length > 0;
  return preferences.folders.some((folder) => folder.id === filter);
}

export type PresetSelectGroup = {
  key: string;
  label: string;
  presets: IllustrationPreset[];
};

export function illustrationPresetSelectGroups(
  catalog: IllustrationPresetCatalog | null | undefined
): PresetSelectGroup[] {
  if (!catalog || !catalog.presets.length) return [];
  const { presets, preferences } = catalog;
  const pinnedSet = new Set(preferences.pinnedPresetIds);
  const pinned = presets.filter((preset) => pinnedSet.has(preset.id));
  const rest = presets.filter((preset) => !pinnedSet.has(preset.id));
  const groups: PresetSelectGroup[] = [];

  if (pinned.length) {
    groups.push({ key: 'pinned', label: '즐겨찾기', presets: pinned });
  }

  if (preferences.folders.length > 0) {
    const byFolder = new Map<string | null, IllustrationPreset[]>();
    const knownFolders = new Set(preferences.folders.map((folder) => folder.id));
    for (const preset of rest) {
      const assigned = preferences.presetFolders[preset.id];
      const key = assigned && knownFolders.has(assigned) ? assigned : null;
      const list = byFolder.get(key);
      if (list) list.push(preset);
      else byFolder.set(key, [preset]);
    }
    for (const folder of preferences.folders) {
      const items = byFolder.get(folder.id);
      if (items?.length)
        groups.push({ key: `folder:${folder.id}`, label: folder.title, presets: items });
    }
    const uncategorized = byFolder.get(null);
    if (uncategorized?.length) {
      groups.push({ key: 'uncategorized', label: '미분류', presets: uncategorized });
    }
    return groups;
  }

  for (const generator of ILLUSTRATION_PRESET_GENERATORS) {
    const items = rest.filter((preset) => preset.generator === generator);
    if (items.length) {
      groups.push({
        key: `gen:${generator}`,
        label: ILLUSTRATION_GENERATOR_META[generator].label,
        presets: items,
      });
    }
  }
  return groups;
}

export function readIllustrationPresetGroupMode(): IllustrationPresetGroupMode {
  const stored = readPresentationSetting(storageKeys.illustrationPresetGroupMode);
  if (stored === 'folders' || stored === 'generator' || stored === 'flat') return stored;
  return 'folders';
}

export function saveIllustrationPresetGroupMode(mode: IllustrationPresetGroupMode) {
  writePresentationSetting(storageKeys.illustrationPresetGroupMode, mode);
}

export function readIllustrationPresetCollapsed(): string[] {
  const stored = tryParseJson(
    readPresentationSetting(storageKeys.illustrationPresetCollapsedGroups),
    []
  );
  return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
}

export function saveIllustrationPresetCollapsed(ids: string[]) {
  if (ids.length)
    writePresentationSetting(storageKeys.illustrationPresetCollapsedGroups, JSON.stringify(ids));
  else removePresentationSetting(storageKeys.illustrationPresetCollapsedGroups);
}
