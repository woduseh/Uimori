import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { currentChatTranslationGuide } from '../execution/translation-guide.js';
import { readSourceRunSnapshot } from '../execution/run-projections.js';
import { HttpError } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import type { FastifyInstance } from 'fastify';
import { type PromptPreview, promptEndpoints, readerEndpoints } from '#contracts';
import { promptOperations, readerOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { defaultProfile } from '../../core/product.js';
import {
  isNativeCreativeProgram,
  type NativeCreativeProgramV1,
  validateMainWritingProgram,
} from '../../core/creative-preset.js';
import {
  compileRisuPrompt,
  resolvePromptValues,
  type PromptValue,
} from '../../core/risu-prompt.js';
import { ValidationError } from '../../core/validation-error.js';
import { validationAppError } from '../app-errors.js';
import { extractNativePhemeProgram } from './native-pheme-preset.js';
import { providerPromptFromCompilation } from '../../core/provider-prompt.js';
import { planNativeMessages } from '../../core/provider-messages.js';
import { ProviderContractError } from '../../core/provider-errors.js';
import { failureLabel } from '../../core/failure-label.js';
import { compileSnapshotPrompt } from './prompt-snapshot.js';
import type { Store } from '../store.js';
import type { RunSnapshot } from '../../core/types.js';
import { buildMainProviderRequest, encodeMainPreview } from '../execution/main-request.js';
import { freezeReservationSnapshot } from '../execution/reservation-snapshot.js';
import { createHash } from 'node:crypto';
import { compileTranslationPrompt, translationInput } from '../../core/auxiliary.js';
import { sourceTimeContext } from './product-auxiliary.js';
import { validateLoreContextPolicy } from '../../core/lore-context.js';
import { createDefaultRisuPrompt } from '../../core/prompt-defaults.js';
import { DEFAULT_MAIN_PROMPT } from '../../core/prompts.js';
import { builtinPromptTemplate, builtinPromptTemplates } from './builtin-prompts.js';
import { promptWorkspace } from './prompt-workspace.js';
import { translationContextMode } from '../../core/translation-settings.js';
import { translationSnapshot } from '../../core/translation-context.js';
import { prepareNativeRisuRun } from '../risu/risu-native-run.js';
import { prepareNativeRisuTranslationPrompt } from '../risu/risu-native-preset.js';
import { requestPreviewRoutes } from '../execution/request-preview.js';
import {
  nativeRisuSnapshotNeedsRefresh,
  prepareNativeRisuReadOnly,
} from '../risu/risu-native-readonly.js';

type PromptPreviewFailure = { code: string; detail?: string };
function previewFailure(caught: unknown): PromptPreviewFailure {
  if (!(caught instanceof ProviderContractError)) {
    process.stderr.write(`PROMPT_PREVIEW_FAILED ${failureLabel(caught)}\n`);
    return { code: 'PROMPT_PREVIEW_FAILED' };
  }
  const split = caught.code.indexOf(':');
  return split < 0
    ? { code: caught.code }
    : { code: caught.code.slice(0, split), detail: caught.code.slice(split + 1) };
}

export function promptRoutes(app: FastifyInstance, store: Store) {
  requestPreviewRoutes(app, store);
  registerEndpoint(app, promptEndpoints.listTemplates, promptOperations.listTemplates, () =>
    builtinPromptTemplates()
  );
  registerEndpoint(app, promptEndpoints.readTemplate, promptOperations.readTemplate, ({ id }) => {
    const template = builtinPromptTemplate(id);
    if (!template) throw new HttpError(404, 'Unknown prompt template');
    return template;
  });
  registerEndpoint(
    app,
    promptEndpoints.cloneNativePreset,
    promptOperations.cloneNativePreset,
    ({ id, title }) => {
      const source = store.product.available('prompt-preset', id);
      if (source.role !== 'main' || isNativeCreativeProgram(source.program)) {
        throw new AppError(400, 'NATIVE_PHEME_SOURCE_UNVERIFIED');
      }
      let nativeProgram: NativeCreativeProgramV1;
      try {
        nativeProgram = extractNativePhemeProgram(source.program, source.values);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
      const nextTitle = title?.trim() || `${source.title} (네이티브)`.slice(0, 200);
      return store.product.promptPreset({
        title: nextTitle,
        role: 'main',
        program: nativeProgram,
        values: resolvePromptValues(nativeProgram, nativeProgram.defaultControlValues ?? {}),
      });
    }
  );
  registerEndpoint(
    app,
    readerEndpoints.previewPrompt,
    readerOperations.previewPrompt,
    async (b): Promise<PromptPreview> => {
      const role = b.role;
      const chat = store.chat(b.chatId);
      const profile = store.product.snapshot(chat.id, role, chat.headRevision) ?? {
        ...defaultProfile(chat.id),
        models: {},
      };
      const values = b.values as Record<string, PromptValue> | undefined;
      let program: import('../../core/creative-preset.js').MainWritingProgram;
      try {
        program =
          b.program === undefined
            ? (profile.promptPresets?.[role]?.program ??
              createDefaultRisuPrompt(DEFAULT_MAIN_PROMPT))
            : validateMainWritingProgram(b.program, role);
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
      if (b.role === 'main' && b.loreContext !== undefined)
        try {
          profile.loreContext = validateLoreContextPolicy(b.loreContext);
        } catch {
          throw new AppError(400, 'INVALID_REQUEST');
        }
      if (role === 'main' && (b.program !== undefined || profile.promptPresets?.main)) {
        const selected = profile.promptPresets?.main;
        const mainPresetId = selected?.id ?? 'preview-draft';
        const mainPresetRevision = selected?.revision ?? 1;
        profile.promptPresets = {
          ...profile.promptPresets,
          main: {
            id: mainPresetId,
            revision: mainPresetRevision,
            title: selected?.title ?? 'Preview draft',
            role: 'main',
            program,
            ...(selected?.values ? { values: selected.values } : {}),
          },
        };
        // Sia P1-1: Apply temporary preview option values BEFORE freezeReservationSnapshot
        // so narrative visibility and EffectiveMainPreset resolve identically to execution!
        if (values !== undefined) {
          profile.promptControls = {
            ...profile.promptControls,
            [`${mainPresetId}@${mainPresetRevision}`]: {
              values,
              combinations: [],
            },
          };
        }
      }
      const base: RunSnapshot = {
        chatId: chat.id,
        parentRevision: chat.headRevision,
        settingsRevision: chat.settingsRevision,
        settings: resolveRunSettings(store.db, chat.settings),
        request: b.request,
        history: store.history(chat.headRevision),
        resources: store.product.resources(chat.id, profile),
        profile,
        ...(b.role === 'main' && b.loreContextReset ? { loreContextReset: true } : {}),
      };
      let snapshot = freezeReservationSnapshot(store, base, {
        purpose: role === 'main' ? 'preview-main' : 'preview-translation',
        executionClock: () => {
          const iso = new Date().toISOString();
          return { iso, unix: Math.floor(Date.parse(iso) / 1000) };
        },
      });
      let previewSource:
        | {
            kind: 'stored' | 'synthetic';
            sourceRevision: string;
            sourceHash: string;
          }
        | undefined;
      const translationGuide =
        role === 'translation' ? currentChatTranslationGuide(store, chat.id) : undefined;
      let compilation: ReturnType<typeof compileRisuPrompt>;
      if (role === 'translation') {
        const source = chat.headRevision
          ? store.source(chat.headRevision)
          : {
              id: 'preview-source',
              chatId: chat.id,
              text: snapshot.request,
              hash: createHash('sha256').update(snapshot.request).digest('hex'),
            };
        const frozen = chat.headRevision
          ? structuredClone(
              readSourceRunSnapshot(store, source as import('../../core/types.js').Source)
            )
          : snapshot;
        const selected = profile.promptPresets?.translation;
        const preset = {
          id: selected?.id ?? 'preview-draft',
          revision: selected?.revision ?? 1,
          title: selected?.title ?? 'Preview draft',
          role: 'translation' as const,
          program,
        };
        const policy = promptWorkspace(store).translationPolicy;
        const mode = translationContextMode(policy.contextMode);
        const fixed = translationSnapshot(
          {
            ...frozen,
            translationGuide,
            profile: {
              ...(frozen.profile ?? { ...defaultProfile(chat.id), models: {} }),
              promptPresets: { ...frozen.profile?.promptPresets, translation: preset },
              promptControls: {
                ...frozen.profile?.promptControls,
                [`${preset.id}@${preset.revision}`]: {
                  values:
                    values ??
                    profile.promptControls?.[`${preset.id}@${preset.revision}`]?.values ??
                    {},
                  combinations: [],
                },
              },
            },
          },
          mode
        );
        const evaluated = await prepareNativeRisuTranslationPrompt(
          nativeRisuSnapshotNeedsRefresh(fixed)
            ? await prepareNativeRisuReadOnly(fixed, 'auxiliary')
            : fixed
        );
        const input = translationInput(
          source,
          sourceTimeContext(evaluated, 'translation', policy.previousSceneTokens),
          evaluated,
          mode
        );
        compilation = compileTranslationPrompt(
          input,
          evaluated,
          'Translate the complete source according to the selected prompt. Return the translated text only.'
        )!;
        previewSource = {
          kind: chat.headRevision ? 'stored' : 'synthetic',
          sourceRevision: source.id,
          sourceHash: source.hash,
        };
      } else {
        // Sia P1-1: Use unified EffectiveMainPreset for both preparation and compilation
        // (avoids RISU_NATIVE_PRESET_RECEIPT_MISMATCH when Novel NativeWork auto-swaps RP Phēmē!).
        snapshot = await prepareNativeRisuRun(snapshot, { preview: true });
        compilation = compileSnapshotPrompt(snapshot).promptCompilation!;
        compilation.warnings.push(...(snapshot.nativeRisuExecution?.issues ?? []));
      }
      const target = profile.models[role];
      let provider = null;
      let error: PromptPreviewFailure | undefined;
      if (target)
        try {
          if (role === 'main') {
            const built = buildMainProviderRequest({ ...snapshot, promptCompilation: compilation });
            compilation = built.snapshot.promptCompilation!;
            provider = encodeMainPreview(built.request, target, {
              codexNative: target.connection.protocol === 'codex-app-server-v1',
            });
          } else {
            const plan = planNativeMessages(
              {
                role,
                modelId: target.modelId,
                stable: { contract: '', tools: [] },
                input: { task: snapshot.request, controls: {} },
                prompt: providerPromptFromCompilation(compilation),
              },
              target.connection.protocol
            );
            provider = {
              protocol: target.connection.protocol,
              modelId: target.modelId,
              kind: 'mapping-only' as const,
              ...plan,
            };
          }
        } catch (caught) {
          error = previewFailure(caught);
        }
      return {
        compilation,
        provider,
        ...(translationGuide !== undefined ? { translationGuide } : {}),
        ...(snapshot.loreContext ? { loreContext: snapshot.loreContext } : {}),
        ...(previewSource ? { previewSource } : {}),
        ...(error ? { error } : {}),
        scope: 'preview-only-no-provider-call',
      };
    }
  );
}
