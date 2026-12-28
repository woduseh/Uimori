import {
  resolveSceneTranslations,
  visibleTranslationJob,
} from '../../../core/translation-display.js';
import {
  canContinueTranslation,
  canRejudgeTranslation,
} from '../../../core/translation-recovery.js';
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
      translationLabel:
        | '번역 보기'
        | '번역 판정만 다시 시도'
        | '이어서 번역'
        | '번역 다시 시도'
        | '번역 생성';
      translationAction: 'switch' | 'rejudge' | 'continue' | 'request';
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
  canRejudge: boolean;
  canRetranslate: boolean;
  control: SceneRepresentationControlState;
};

export function resolveDisplayTranslationJob(
  source: Pick<Source, 'id' | 'hash'>,
  jobs: readonly Job[]
): Job | undefined {
  return visibleTranslationJob(source, jobs);
}

export function deriveSceneRepresentation(input: {
  source: Pick<Source, 'id' | 'hash'>;
  jobs: readonly Job[];
  mode: ReaderMode;
  translationRequestPending: boolean;
}): SceneRepresentationState {
  const { source, jobs, mode, translationRequestPending } = input;
  const { translation, staleTranslation, displayTranslation, translationOutdated } =
    resolveSceneTranslations(source, jobs);
  const translationActive = !!translation && ACTIVE_JOB_STATUSES.has(translation.status);
  const translationRetryable = !!translation && RETRYABLE_JOB_STATUSES.has(translation.status);
  const validTranslation =
    displayTranslation?.result?.sourceRevision === source.id ? displayTranslation.result : null;
  const translationLoading = translationRequestPending || translationActive;
  const canRejudge = !!translation && canRejudgeTranslation(translation);
  const canRetranslate =
    !translationActive &&
    (canRejudge || translationOutdated || (!!translation && !translationRetryable));
  const translationAction =
    validTranslation || translationActive
      ? 'switch'
      : canRejudge
        ? 'rejudge'
        : translation && canContinueTranslation(translation)
          ? 'continue'
          : 'request';
  const translationLabel = (
    {
      switch: '번역 보기',
      rejudge: '번역 판정만 다시 시도',
      continue: '이어서 번역',
      request: translation ? '번역 다시 시도' : '번역 생성',
    } as const
  )[translationAction];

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
    canRejudge,
    canRetranslate,
    control,
  };
}
