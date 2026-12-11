import { createHash } from 'node:crypto';
import { sourceHash } from '../../core/source-history.js';
import type {
  TranslationJudgmentPolicy,
  TranslationRefusalVerdict,
} from '../../core/translation-settings.js';
import {
  executeJudgment,
  fitJudgmentResponse,
  type JudgmentHooks,
  type JudgmentRequest,
} from './judgment.js';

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
