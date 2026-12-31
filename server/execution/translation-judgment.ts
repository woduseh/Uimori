import { createHash } from 'node:crypto';
import { sourceHash } from '../../core/source-history.js';
import type { WireRecord } from '../../core/transport.js';
import {
  validateTranslationJudgmentPolicy,
  type TranslationJudgmentPolicy,
  type TranslationRefusalVerdict,
} from '../../core/translation-settings.js';
import {
  executeJudgment,
  fitJudgmentResponse,
  readJudgmentRequest,
  type JudgmentHooks,
  type JudgmentRequest,
} from './judgment.js';
import { HttpError, record } from '../request-validation.js';

export function translationJudgmentInputHash(
  sourceHash: string,
  candidate: string,
  policy: TranslationJudgmentPolicy
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: 'translation-refusal-jev-v3',
        sourceHash,
        response: candidate,
        policy,
      })
    )
    .digest('hex');
}

export function validateTranslationJudgmentWire(
  sourceHash: string,
  policy: unknown,
  wire: WireRecord,
  expectedResponse?: string
) {
  const judgment = validateTranslationJudgmentPolicy(policy);
  const response = record(readJudgmentRequest(wire)?.state).response;
  if (
    typeof response !== 'string' ||
    (expectedResponse !== undefined && response !== expectedResponse)
  )
    throw new HttpError(400, 'TRANSLATION_JUDGMENT_ATTEMPT_MISMATCH');
  if (
    wire.nativeScript ||
    wire.judgment?.kind !== 'translation-refusal' ||
    wire.judgment.inputHash !== translationJudgmentInputHash(sourceHash, response, judgment)
  )
    throw new HttpError(400, 'TRANSLATION_JUDGMENT_ATTEMPT_MISMATCH');
}

export function translationJudgmentRequest(
  originalHash: string,
  candidate: string,
  options: { verbatimMatch?: boolean; truncated?: boolean } = {}
): JudgmentRequest {
  const matchesSourceVerbatim = options.verbatimMatch ?? sourceHash(candidate) === originalHash;
  return {
    state: {
      response: candidate,
      ...(matchesSourceVerbatim ? { matchesSourceVerbatim: true } : {}),
      ...(options.truncated ? { truncatedForJudgment: true } : {}),
    },
    questions: {
      explicitRefusal: {
        type: 'noul',
        instructions:
          'Is the assistant itself explicitly refusing to translate the passage? A refusal within the translated material belongs to its speaker. An apology or clarification alone does not count.',
      },
    },
  };
}

export async function judgeTranslationRefusal(
  candidate: string,
  originalHash: string,
  policy: TranslationJudgmentPolicy,
  hooks: JudgmentHooks & { evaluatedSourceHash?: string }
) {
  const candidateHash = sourceHash(candidate);
  const verbatimMatch =
    candidateHash === originalHash ||
    (hooks.evaluatedSourceHash !== undefined && candidateHash === hooks.evaluatedSourceHash);
  const request = fitJudgmentResponse(
    candidate,
    (text, truncated) =>
      translationJudgmentRequest(originalHash, text, { verbatimMatch, truncated }),
    hooks.target,
    hooks.settings?.longContext
  );
  const result = await executeJudgment(
    request,
    translationJudgmentInputHash(originalHash, candidate, policy),
    null,
    { ...hooks, kind: 'translation-refusal' }
  );
  const verdict: TranslationRefusalVerdict =
    result.scores.explicitRefusal! >= policy.threshold ? 'refused' : 'accepted';
  return { ...result, verdict };
}
