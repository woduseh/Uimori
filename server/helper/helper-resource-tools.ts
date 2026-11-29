import type { HelperReadFit } from './helper-read-fit.js';
import {
  appearanceOperations,
  deletionOperations,
  resourceEditorOperations,
} from '#contracts/operations';
import { parseInput } from '../endpoint.js';
import {
  illustrationPresetCatalog,
  deleteIllustrationPreset,
} from '../illustration/illustration-presets.js';
import { emptyIllustrationPreset } from '../../core/illustration-presets.js';
import { themeCatalog, deleteTheme } from '../library/themes.js';
import {
  THEME_COLOR_KEYS,
  THEME_SLOTS,
  BUILTIN_THEMES,
  themeDefinition,
} from '../../core/themes.js';
import { storyUiStyles } from '../../core/story-ui-style.js';
import type { ResourceKind, ResourceModel } from '../../core/resource-editing.js';
import { editableResource } from '../../core/resource-editing.js';
import type { Content } from '../../core/product.js';
import type { Store } from '../store.js';
import {
  cloneResource,
  readForEdit,
  saveResource,
  undoResource,
} from '../library/resource-service.js';
import { deleteLibraryItem } from '../library/library-deletion.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { number, text } from '../request-validation.js';
import { patchHelperResource, readHelperResource } from './helper-resource-editing.js';
import { patchHelperResources } from './helper-resource-batch.js';
import { readHelperResources, validateHelperPreset } from './helper-resource-inspection.js';

const RESOURCE_KINDS = [
  'content',
  'prompt-preset',
  'prompt-workspace',
  'theme',
  'illustration-preset',
] as const;

type ResourceMutationTarget = { kind: ResourceKind; id: string | null };
type ResourceOperationMeta =
  | { effect: 'read' }
  | {
      effect: 'mutation';
      target: (args: Record<string, unknown>) => ResourceMutationTarget | null;
      targets?: (args: Record<string, unknown>) => ResourceMutationTarget[];
    };

function resourceTarget(args: Record<string, unknown>): ResourceMutationTarget | null {
  if (!(RESOURCE_KINDS as readonly string[]).includes(String(args.kind))) return null;
  if (args.id != null && typeof args.id !== 'string') return null;
  return {
    kind: args.kind as ResourceKind,
    id: args.kind === 'prompt-workspace' ? 'current' : ((args.id as string | null) ?? null),
  };
}

const RESOURCE_OPERATIONS: Record<string, ResourceOperationMeta> = {
  'illustration-preset.list': { effect: 'read' },
  'illustration-preset.guide': { effect: 'read' },
  'theme.list': { effect: 'read' },
  'theme.guide': { effect: 'read' },
  'resource.read': { effect: 'read' },
  'resource.readMany': { effect: 'read' },
  'preset.validate': { effect: 'read' },
  'resource.patch': { effect: 'mutation', target: resourceTarget },
  'resource.patchMany': {
    effect: 'mutation',
    target: () => null,
    targets: (args) =>
      Array.isArray(args.items)
        ? args.items.flatMap((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
            const target = resourceTarget(item as Record<string, unknown>);
            return target ? [target] : [];
          })
        : [],
  },
  'resource.clone': {
    effect: 'mutation',
    target: (args) =>
      args.kind === 'content' || args.kind === 'prompt-preset'
        ? { kind: args.kind, id: null }
        : null,
  },
  'resource.save': { effect: 'mutation', target: resourceTarget },
  'resource.undo': { effect: 'mutation', target: resourceTarget },
  'resource.delete': { effect: 'mutation', target: resourceTarget },
  'image.update-metadata': {
    effect: 'mutation',
    target: (args) =>
      typeof args.contentId === 'string' ? { kind: 'content', id: args.contentId } : null,
  },
};

export function helperResourceOperation(
  name: string,
  args: Record<string, unknown> = {}
):
  | { readOnly: true }
  | { readOnly: false; target: ResourceMutationTarget | null; targets?: ResourceMutationTarget[] }
  | undefined {
  const definition = RESOURCE_OPERATIONS[name];
  if (!definition) return undefined;
  return definition.effect === 'read'
    ? { readOnly: true }
    : {
        readOnly: false,
        target: definition.target(args),
        ...(definition.targets ? { targets: definition.targets(args) } : {}),
      };
}
const summary = (result: ReturnType<typeof saveResource>) => ({
  created: result.created,
  revision: result.saved.revision,
  ...('id' in result.saved
    ? { id: result.saved.id, title: result.saved.title }
    : { id: 'current' }),
});

export function invokeResourceTool(
  store: Store,
  name: string,
  args: Record<string, unknown>,
  fits?: HelperReadFit
): unknown {
  if (name === 'resource.readMany') return readHelperResources(store, args.items, fits);
  if (name === 'resource.patchMany') return patchHelperResources(store, args.items);
  if (name === 'preset.validate') return validateHelperPreset(store, args, fits);
  if (name === 'illustration-preset.list') {
    const catalog = illustrationPresetCatalog(store);
    return {
      ...catalog,
      presets: catalog.presets.map(({ id, revision, title, description, generator }) => ({
        id,
        revision,
        title,
        description,
        generator,
      })),
    };
  }
  if (name === 'illustration-preset.guide')
    return {
      example: emptyIllustrationPreset(),
      contract:
        'Save with resource.save kind=illustration-preset. Required title and generator (codex, comfyui or novelai), optional description and styleGuidance, comfyui: {workflow, negativeGuidance}, novelai: {negativeGuidance}. workflow is API-format JSON with {{prompt}}, {{negative}}, {{seed}} placeholders; an empty workflow is valid for Codex but cannot generate with ComfyUI. The selected recipe chooses the generator and uses its shared local environment. No provider IDs, credentials, automatic-generation policies or chat reference images belong here. Portable exports are v2; v1 infers comfyui when a workflow exists, otherwise codex. Saving an in-use preset affects future reservations; existing jobs and retries keep frozen input. Saving a new preset does not select it. User selection priority: chat, bot, global. No image generation on save.',
    };
  if (name === 'theme.list') {
    const catalog = themeCatalog(store);
    return {
      themes: catalog.themes.map(({ id, revision, title, description, storyUi }) => ({
        id,
        revision,
        title,
        description,
        ...(storyUi ? { storyUi: { baseStyle: storyUi.baseStyle } } : {}),
      })),
      palettes: catalog.palettes.map((palette) => ({
        id: palette.id,
        ...('revision' in palette ? { revision: palette.revision } : {}),
        title: palette.title,
        description: palette.description,
      })),
      preferences: catalog.preferences,
    };
  }
  if (name === 'theme.guide')
    return {
      colors: THEME_COLOR_KEYS,
      slots: THEME_SLOTS,
      optionalSlots: ['portrait', 'request-persona'],
      example: themeDefinition(BUILTIN_THEMES[1]),
      storyUi: {
        baseStyles: storyUiStyles,
        example: {
          title: 'Moonlit archive',
          description: 'Lavender paper and dark violet ink for an occult archive.',
          storyUi: {
            baseStyle: 'fantasy',
            css: '& { --story-paper: #f1ebf3; --story-surface: #fffbff; --story-ink: #292132; --story-border: #927d9c; --story-accent: #583a6c; } .story-ui-tabs { border-bottom: 1px solid var(--story-border); }',
          },
        },
        workflow:
          'For the current chat, use the id of the role=bot item in writing.packages. In library scope, use the captured bot editor target or discover the requested bot with data.search scope=library and output=documents. Use resource.read kind=content with that ID, then follow source.path and read the authored description, personality, scenario or other relevant paths. Base the theme on those details and the user’s request. Save using resource.save kind=theme, with model shaped like the example. For existing themes, use current revision and resource.patch to preserve unrelated CSS and layout. When asked to apply for a bot, use theme.list preference revision and theme.select with dimension=storyUi, scope=bot, targetId=bot ID and themeId=saved theme ID. A bot default applies to its chats with auto style. For an explicit current-chat override, use settings.update for chat.storyUiStyle with theme:<theme ID>; auto follows the bot default or model choice. Previews and proposals do not authorize saving or selection.',
        css: 'Use & for the Story UI panel. --story-paper, --story-surface, --story-ink, --story-muted, --story-border, --story-accent, --story-accent-ink, --story-accent-text, --story-radius, --story-font and --story-display control the shared skin; a theme that sets only some of them gets muted text from its ink and accent text from its accent. Every component is ordinary markup with a story-ui-* class, including .story-ui-frame (data-kind, data-accent), .story-ui-message, .story-ui-bubble, .story-ui-post, .story-ui-notice, .story-ui-badge, .story-ui-stat, .story-ui-gauge, .story-ui-card, .story-ui-button, .story-ui-tabs, .story-ui-field, .story-ui-table and .story-ui-chart. A theme on a named base style renders with the light palette of that style. Use ordinary style rules and @media/@supports, with legible contrast, focus indicators and responsive sizing. Styles only affect the rendered Story UI panel. The renderer ignores global at-rules such as @import, @font-face and @property. Use registered font families and CSS only.',
        boardCss:
          'Optional storyUi.boardCss styles the body of the Status side-panel tab that shows pinned blocks, not the blocks themselves and not the app tabs. Use & for the panel body; it sets --board-paper (background), --board-ink, --board-muted, --board-line, --board-selected (selected slot chip) and --board-font, and .story-board-slots > button[aria-selected="true"] is the selected chip. Decorations stay inside the body. Without boardCss the body follows the built-in style colors of the pinned block.',
      },
      contract:
        'Save with resource.save kind=theme. title required. colors.light/dark map the documented names without -- to hex colors. appCss styles the app; messageCss is a low-priority layer in each Risu message ShadowRoot. templateHtml needs exactly one native slot for each name: request, heading, body, actions; templateCss styles that layout ShadowRoot. Optional single portrait and request-persona slots project app-owned portraits and zoom controls; request-persona belongs beside submitted user input. An optional data-uimori-body-scroll marker on the body slot opts into bounded inner scrolling with reading/navigation support. Do not hardcode character URLs. Empty HTML uses the default. No JavaScript or CBS in themes. Preserve reading preferences and bot HTML. Use responsive CSS. Stable data-uimori-part hooks: scene, scene-frame, request, heading, body, actions, composer-input, scene-portraits, portrait-group, bot-portrait, persona-portrait. Layout and palette selection are independent server preferences; saved theme colors remain portable. External images remain URL references; data URLs travel with JSON. Saving does not select. Use palette.list/save for independent color presets, font.list/register for named public HTTPS font files, and theme.select or font.select only when application is explicitly requested. A preview/proposal alone is not a save or apply request. Full guide: docs/THEME-AUTHORING.md.',
    };
  if (name === 'image.update-metadata') {
    const id = text(args.contentId, 'content ID', 100);
    const expectedRevision = number(args.expectedRevision, 'revision');
    const content = readForEdit(store, 'content', id) as Content;
    if (content.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
    const imageId = text(args.imageId, 'image ID', 200);
    if (!content.package.images?.some((image) => image.id === imageId))
      throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
    const title = text(args.title, 'image title', 200);
    const description = text(args.description, 'image description', 2000, true);
    return summary(
      saveResource(store, {
        kind: 'content',
        id,
        expectedRevision,
        model: {
          ...editableResource('content', content),
          package: {
            ...content.package,
            images: content.package.images.map((image) =>
              image.id === imageId ? { ...image, title, description } : image
            ),
          },
        } as ResourceModel,
      })
    );
  }
  if (
    !['content', 'prompt-preset', 'prompt-workspace', 'theme', 'illustration-preset'].includes(
      String(args.kind)
    )
  )
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'kind must be content, prompt-preset, prompt-workspace, theme or illustration-preset'
    );
  const kind = args.kind as ResourceKind;
  if (name === 'resource.clone') {
    const result = cloneResource(
      store,
      parseInput(resourceEditorOperations.cloneResource.input, args)
    );
    return { ...summary(result), source: result.source };
  }
  if (name === 'resource.save') {
    const input = parseInput(resourceEditorOperations.saveResource.input, args);
    return summary(
      saveResource(store, {
        ...input,
        id: input.id ?? null,
        model: input.model as ResourceModel,
      })
    );
  }
  if (name === 'resource.undo') {
    const input = parseInput(resourceEditorOperations.undoResource.input, args);
    return summary(undoResource(store, input.kind, input.id, input.expectedRevision));
  }
  if (name === 'resource.delete' && kind !== 'prompt-workspace') {
    const { kind: _kind, ...target } = args;
    const { id, expectedRevision } = parseInput(
      kind === 'theme'
        ? appearanceOperations.deleteTheme.input
        : deletionOperations.deleteLibraryItem.input,
      target
    );
    if (kind === 'illustration-preset')
      return deleteIllustrationPreset(store, id, expectedRevision);
    if (kind === 'theme') return deleteTheme(store, id, expectedRevision);
    return deleteLibraryItem(store, kind, id, { expectedRevision });
  }
  const id = args.id == null ? null : text(args.id, 'resource ID', 100);
  if (name === 'resource.read') return readHelperResource(store, kind, id ?? 'current', args, fits);
  if (name === 'resource.patch') {
    if (!id) throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'id is required');
    return patchHelperResource(
      store,
      kind,
      id,
      number(args.expectedRevision, 'revision'),
      args.changes
    );
  }
  throw new HelperToolError(
    400,
    'INVALID_ARGUMENTS',
    'Unsupported resource operation for this kind'
  );
}
