import { risuPresetEndpoints } from './domains/risuPreset/endpoints.js';
import { risuEndpoints } from './domains/risu/endpoints.js';
import { appearanceEndpoints } from './domains/appearance/endpoints.js';
import { bgmEndpoints } from './domains/bgm/endpoints.js';
import { chatEndpoints } from './domains/chat/endpoints.js';
import { chatSettingsEndpoints } from './domains/chat-settings/endpoints.js';
import { deletionEndpoints } from './domains/deletion/endpoints.js';
import { acpEndpoints } from './domains/acp/endpoints.js';
import { illustrationEndpoints } from './domains/illustrations/endpoints.js';
import { libraryEndpoints } from './domains/library/endpoints.js';
import { narrativeEndpoints } from './domains/narrative/endpoints.js';
import { personalWorkspaceEndpoints } from './domains/personal-workspace/endpoints.js';
import { promptEndpoints } from './domains/prompts/endpoints.js';
import { providerEndpoints } from './domains/providers/endpoints.js';
import { readerEndpoints } from './domains/reader/endpoints.js';
import { resourceEditorEndpoints } from './domains/resource-editors/endpoints.js';
import { selfHostEndpoints } from './domains/self-host/endpoints.js';
import { storyEndpoints } from './domains/story/endpoints.js';
import { transferEndpoints } from './domains/transfer/endpoints.js';
import { translationEndpoints } from './domains/translation/endpoints.js';

export const allEndpoints = {
  risuPreset: risuPresetEndpoints,
  risu: risuEndpoints,
  appearance: appearanceEndpoints,
  bgm: bgmEndpoints,
  chat: chatEndpoints,
  'chat-settings': chatSettingsEndpoints,
  deletion: deletionEndpoints,
  acp: acpEndpoints,
  illustrations: illustrationEndpoints,
  library: libraryEndpoints,
  narrative: narrativeEndpoints,
  'personal-workspace': personalWorkspaceEndpoints,
  prompts: promptEndpoints,
  providers: providerEndpoints,
  reader: readerEndpoints,
  resourceEditors: resourceEditorEndpoints,
  'self-host': selfHostEndpoints,
  story: storyEndpoints,
  transfer: transferEndpoints,
  translation: translationEndpoints,
};
