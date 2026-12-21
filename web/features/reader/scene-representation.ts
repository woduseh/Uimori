import {
  displayTranslationJob,
  latestStaleTranslation,
  latestTranslation,
} from '../../../core/translation-display.js';
import { canContinueTranslation } from '../../../core/translation-recovery.js';
import type { Job, Source } from '../../../core/types.js';
import type { ReaderMode } from './scene-text-draft.js';

const ACTIVE_JOB_STATUSES = new Set<Job['status']>(['queued', 'running']);
const RETRYABLE_JOB_STATUSES = new Set<Job['status'] | 'refused'>([
  'failed',
  'refused',
  'cancelled',
  'partial',
  'interrupted',
]);

export type SceneRepresentationControlState =
  | {
      kind: 'toggle';
      activeMode: ReaderMode | null;
      translationLabel: '번역 보기' | '이어서 번역' | '번역 다시 시도' | '번역 생성';
      translationAction: 'switch' | 'continue' | 'request';
      translationDisabled: boolean;
    }
  | {
      kind: 'generate';
      label: '번역 생성';
      disabled: boolean;
    };

export type SceneRepresentationState = {
  translation: Job | undefined;
  staleTranslation: Job | undefined;
  displayTranslation: Job | undefined;
  validTranslation: Job['result'] | null;
  translationOutdated: boolean;
  translationActive: boolean;
  translationRetryable: boolean;
  translationLoading: boolean;
  canRetranslate: boolean;
  control: SceneRepresentationControlState;
};

export function resolveDisplayTranslationJob(
  source: Pick<Source, 'id' | 'hash'>,
  jobs: readonly Job[]
): Job | undefined {
  const translation = latestTranslation(source, jobs);
  const currentDisplayTranslation = displayTranslationJob(source, translation);
  if (currentDisplayTranslation) return currentDisplayTranslation;
  const translationActive = !!translation && ACTIVE_JOB_STATUSES.has(translation.status);
  return !translationActive ? latestStaleTranslation(source, jobs) : undefined;
}

export function deriveSceneRepresentation(input: {
  source: Pick<Source, 'id' | 'hash'>;
  jobs: readonly Job[];
  mode: ReaderMode;
  translationRequestPending: boolean;
}): SceneRepresentationState {
  const { source, jobs, mode, translationRequestPending } = input;
  const translation = latestTranslation(source, jobs);
  const currentDisplayTranslation = displayTranslationJob(source, translation);
  const staleTranslation = latestStaleTranslation(source, jobs);
  const translationActive = !!translation && ACTIVE_JOB_STATUSES.has(translation.status);
  const translationRetryable = !!translation && RETRYABLE_JOB_STATUSES.has(translation.status);
  const displayTranslation =
    currentDisplayTranslation ?? (!translationActive ? staleTranslation : undefined);
  const translationOutdated = !currentDisplayTranslation && !!displayTranslation;
  const validTranslation =
    displayTranslation?.result?.sourceRevision === source.id ? displayTranslation.result : null;
  const translationLoading = translationRequestPending || translationActive;
  const canRetranslate =
    (!!translation && !translationActive && !translationRetryable) ||
    (translationOutdated && !translationActive);
  const canSwitchToTranslation = !!validTranslation || translationActive;
  const canContinue =
    !canSwitchToTranslation && !!translation && canContinueTranslation(translation);
  const translationAction: 'switch' | 'continue' | 'request' = canSwitchToTranslation
    ? 'switch'
    : canContinue
      ? 'continue'
      : 'request';
  const translationLabel: '번역 보기' | '이어서 번역' | '번역 다시 시도' | '번역 생성' =
    canSwitchToTranslation
      ? '번역 보기'
      : canContinue
        ? '이어서 번역'
        : translation
          ? '번역 다시 시도'
          : '번역 생성';

  const activeMode: ReaderMode | null =
    mode === 'translation' && translationAction !== 'switch' ? null : mode;

  const control: SceneRepresentationControlState =
    translation || displayTranslation || mode === 'translation'
      ? {
          kind: 'toggle',
          activeMode,
          translationLabel,
          translationAction,
          translationDisabled: translationAction !== 'switch' && translationRequestPending,
        }
      : {
          kind: 'generate',
          label: '번역 생성',
          disabled: translationRequestPending,
        };

  return {
    translation,
    staleTranslation,
    displayTranslation,
    validTranslation,
    translationOutdated,
    translationActive,
    translationRetryable,
    translationLoading,
    canRetranslate,
    control,
  };
}
