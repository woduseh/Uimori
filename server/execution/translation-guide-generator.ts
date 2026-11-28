import type { FastifyInstance } from 'fastify';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { modelTimeoutMs, workspaceModelRef } from '../../core/product.js';
import {
  TRANSLATION_GUIDE_LIMITS,
  type TranslationGuide,
  validateTranslationGuide,
} from '../../core/translation-guide.js';
import {
  executeProvider,
  ProviderContractError,
  type ProviderExecutionOptions,
  type ProviderRequest,
  transportConnection,
} from '../../core/transport.js';
import { AppError } from '../app-errors.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import { fields, HttpError, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

type Options = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex' | 'vertexRequestTier'
> & { signal: AbortSignal; track: (work: Promise<void>) => void };

const TRANSLATION_GUIDE_CONTRACT = [
  'You design concise, high-impact Korean translation guides for interactive fiction character cards in Uimori.',
  'Return strictly a single JSON object (no markdown fences, no commentary) with shape:',
  '{"instructions": string, "terms": [{"source": string, "target": string, "note"?: string}]}',
  'Rules:',
  '- Write `instructions` in natural Korean covering: character-pair speech registers (반말/존댓말/해요체/하십시오체), verbal habits/catchphrases, tone shifts, narrator register, and address rules.',
  '- Populate `terms` with proper nouns (names, nicknames, locations, organizations, signature items/skills) where consistent Korean spelling matters; include concise `note` conditions when ambiguous.',
  '- Do not include generic prose advice ("translate naturally", "preserve meaning"); keep every rule specific to this character/world.',
  `- Keep instructions under ${TRANSLATION_GUIDE_LIMITS.instructions} chars and terms under 60 high-value entries.`,
].join('\n');

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new HttpError(502, 'Translation guide output was not valid JSON');
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'Translation guide output was not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export function sanitizeGeneratedGuide(raw: string): TranslationGuide {
  const parsed = extractJsonObject(raw);
  const instructions =
    typeof parsed.instructions === 'string'
      ? parsed.instructions.trim().slice(0, TRANSLATION_GUIDE_LIMITS.instructions)
      : '';
  const rawTerms = Array.isArray(parsed.terms) ? parsed.terms : [];
  const seen = new Set<string>();
  const terms: TranslationGuide['terms'] = [];
  for (const entry of rawTerms) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const source =
      typeof item.source === 'string'
        ? item.source.trim().slice(0, TRANSLATION_GUIDE_LIMITS.term)
        : '';
    const target =
      typeof item.target === 'string'
        ? item.target.trim().slice(0, TRANSLATION_GUIDE_LIMITS.term)
        : '';
    if (!source || !target) continue;
    const key = `${source.toLowerCase()}::${target.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const note =
      typeof item.note === 'string' && item.note.trim()
        ? item.note.trim().slice(0, TRANSLATION_GUIDE_LIMITS.note)
        : undefined;
    terms.push(note ? { source, target, note } : { source, target });
    if (terms.length >= TRANSLATION_GUIDE_LIMITS.terms) break;
  }
  return validateTranslationGuide({ instructions, terms });
}

export function translationGuideGeneratorRoutes(
  app: FastifyInstance,
  store: Store,
  options: Options
) {
  app.post(
    '/api/translation-guide/generate',
    { bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      const body = record(request.body);
      fields(body, [
        'title',
        'description',
        'personality',
        'scenario',
        'firstMessage',
        'loreExcerpt',
        'personaTitle',
        'personaDescription',
        'existingGuide',
      ]);
      const title = text(body.title, 'title', 300, true);
      const description = text(body.description ?? '', 'description', 40_000, true);
      const personality = text(body.personality ?? '', 'personality', 16_000, true);
      const scenario = text(body.scenario ?? '', 'scenario', 16_000, true);
      const firstMessage = text(body.firstMessage ?? '', 'firstMessage', 16_000, true);
      const loreExcerpt = text(body.loreExcerpt ?? '', 'loreExcerpt', 24_000, true);
      const personaTitle = text(body.personaTitle ?? '', 'personaTitle', 300, true);
      const personaDescription = text(
        body.personaDescription ?? '',
        'personaDescription',
        8_000,
        true
      );

      const workspace = promptWorkspace(store);
      const selected =
        workspaceModelRef(workspace, 'translation') ??
        workspaceModelRef(workspace, 'script') ??
        workspaceModelRef(workspace, 'main');
      if (!selected) throw new AppError(409, 'MODEL_REQUIRED', { role: 'translation' });
      const model = store.product.modelSnapshot(selected.id, 'translation');

      const input: ProviderRequest = {
        role: 'translation',
        ...modelRequestFields(model),
        generation: generationFromModel(model),
        contextBudget: contextBudgetForModel(model),
        stable: { contract: TRANSLATION_GUIDE_CONTRACT, tools: [] },
        input: {
          task: JSON.stringify({
            bot: {
              title,
              description: description.slice(0, 12_000),
              personality: personality.slice(0, 4_000),
              scenario: scenario.slice(0, 4_000),
              firstMessage: firstMessage.slice(0, 4_000),
              loreExcerpt: loreExcerpt.slice(0, 8_000),
            },
            ...(personaTitle || personaDescription
              ? {
                  persona: {
                    title: personaTitle,
                    description: personaDescription.slice(0, 3_000),
                  },
                }
              : {}),
            ...(body.existingGuide ? { existingGuide: body.existingGuide } : {}),
          }),
          controls: {},
        },
      };

      const disconnected = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      };
      reply.raw.on('close', onClose);
      const timeoutMs = modelTimeoutMs(model);
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([options.signal, disconnected.signal, timeout]);
      const authorize = () => {
        if (signal.aborted) throw new HttpError(408, 'Translation guide generation cancelled');
        store.product.authorize(model.connection);
      };

      const work = (async () => {
        let attemptId: string | undefined;
        let finished = false;
        try {
          authorize();
          const result = await executeProvider(transportConnection(model.connection), input, {
            ...options,
            signal,
            timeoutMs,
            beforeTurn: authorize,
            onWire: (wire) => {
              authorize();
              attemptId = store.product.startAttempt(null, null, null, wire, {
                kind: 'translation',
                retainContent: false,
              });
            },
          });
          if (attemptId) store.product.finishAttempt(attemptId, result);
          finished = true;
          if (timeout.aborted) throw new HttpError(504, 'Translation guide generation timed out');
          authorize();
          if (result.status !== 'completed' || !result.text.trim()) {
            throw new HttpError(502, 'Translation guide model did not return content');
          }
          return { guide: sanitizeGeneratedGuide(result.text) };
        } catch (error) {
          if (attemptId && !finished) {
            store.product.finishAttempt(attemptId, uncertainAttemptResult(signal.aborted));
          }
          throw error;
        }
      })();

      options.track(
        work.then(
          () => {},
          () => {}
        )
      );
      try {
        return await work;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error instanceof ProviderContractError) {
          throw new HttpError(502, 'Translation guide generation failed');
        }
        throw error;
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );
}
