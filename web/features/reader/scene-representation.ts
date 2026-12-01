import { displayTranslationJob, latestTranslation } from '../../../core/translation-display.js';
import type { Job, Source } from '../../../core/types.js';
import type { ReaderMode } from './SceneTextEditor.js';

const ACTIVE_JOB_STATUSES = new Set<Job['status']>(['queued', 'running']);
const RETRYABLE_JOB_STATUSES = new Set<Job['status']>([
  'failed',
  'cancelled',
  'partial',
  'interrupted',
]);

export type SceneRepresentationControlState =
  | {
      kind: 'toggle';
      activeMode: ReaderMode;
      translationLabel: '번역 보기' | '번역 다시 시도' | '번역 생성';
      translationAction: 'switch' | 'request';
      translationDisabled: boolean;
    }
  | {
      kind: 'generate';
      label: '번역 생성';
      disabled: boolean;
    };

export type SceneRepresentationState = {
  translation: Job | undefined;
  displayTranslation: Job | undefined;
  validTranslation: Job['result'] | null;
  translationActive: boolean;
  translationRetryable: boolean;
  translationLoading: boolean;
  canRetranslate: boolean;
  control: SceneRepresentationControlState;
};

export function deriveSceneRepresentation(input: {
  source: Pick<Source, 'id' | 'hash'>;
  jobs: readonly Job[];
  mode: ReaderMode;
  translationRequestPending: boolean;
}): SceneRepresentationState {
  const { source, jobs, mode, translationRequestPending } = input;
  const translation = latestTranslation(source, jobs);
  const displayTranslation = displayTranslationJob(source, translation);
  const validTranslation =
    displayTranslation?.result?.sourceRevision === source.id &&
    displayTranslation.result.sourceHash === source.hash
      ? displayTranslation.result
      : null;
  const translationActive = !!translation && ACTIVE_JOB_STATUSES.has(translation.status);
  const translationRetryable = !!translation && RETRYABLE_JOB_STATUSES.has(translation.status);
  const translationLoading = translationRequestPending || translationActive;
  const canRetranslate = !!translation && !translationActive && !translationRetryable;
  const canSwitchToTranslation = !!validTranslation || translationActive;
  const translationAction: 'switch' | 'request' = canSwitchToTranslation ? 'switch' : 'request';
  const translationLabel: '번역 보기' | '번역 다시 시도' | '번역 생성' = canSwitchToTranslation
    ? '번역 보기'
    : translation
      ? '번역 다시 시도'
      : '번역 생성';

  const control: SceneRepresentationControlState =
    translation || mode === 'translation'
      ? {
          kind: 'toggle',
          activeMode: mode,
          translationLabel,
          translationAction,
          translationDisabled: translationAction === 'request' && translationRequestPending,
        }
      : {
          kind: 'generate',
          label: '번역 생성',
          disabled: translationRequestPending,
        };

  return {
    translation,
    displayTranslation,
    validTranslation,
    translationActive,
    translationRetryable,
    translationLoading,
    canRetranslate,
    control,
  };
}
