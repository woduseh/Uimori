import type { Job, Source } from './types.js';

type TranslationSource = Pick<Source, 'id' | 'hash'>;

function translationCandidates(source: TranslationSource, jobs: readonly Job[]) {
  let translation: Job | undefined;
  let staleTranslation: Job | undefined;
  for (const job of jobs) {
    if (job.kind !== 'translation' || job.sourceRevision !== source.id) continue;
    // Revisions can tie on imported histories. Keep the first as the old stable sort did.
    if (job.status !== 'stale' && job.sourceHash === source.hash) {
      if (!translation || (job.revision ?? 1) > (translation.revision ?? 1)) translation = job;
    } else if (
      job.result?.text &&
      job.result.partial !== true &&
      (!staleTranslation || (job.revision ?? 1) > (staleTranslation.revision ?? 1))
    ) {
      staleTranslation = job;
    }
  }
  return { translation, staleTranslation };
}

export function latestTranslation(source: TranslationSource, jobs: readonly Job[]) {
  return translationCandidates(source, jobs).translation;
}

export function latestStaleTranslation(source: TranslationSource, jobs: readonly Job[]) {
  return translationCandidates(source, jobs).staleTranslation;
}

export function displayTranslationJob(
  source: Pick<Source, 'id' | 'hash'>,
  job?: Job
): Job | undefined {
  if (
    !job ||
    job.kind !== 'translation' ||
    job.sourceRevision !== source.id ||
    job.sourceHash !== source.hash
  )
    return undefined;
  const displayed =
    job.status === 'completed'
      ? job
      : job.previousResult
        ? {
            ...job,
            id: job.previousResult.jobId,
            revision: job.previousResult.revision,
            status: 'completed' as const,
            result: job.previousResult.result,
            translationLayout: job.previousResult.translationLayout,
          }
        : undefined;
  return displayed?.result?.sourceRevision === source.id &&
    displayed.result.sourceHash === source.hash
    ? displayed
    : undefined;
}

export function resolveSceneTranslations(source: TranslationSource, jobs: readonly Job[]) {
  const { translation, staleTranslation } = translationCandidates(source, jobs);
  const current = displayTranslationJob(source, translation);
  // An in-flight replacement can keep showing the previous successful result
  // for this revision, but must not fall back to a different source hash.
  const translating = translation?.status === 'queued' || translation?.status === 'running';
  const displayTranslation = current ?? (translating ? undefined : staleTranslation);
  return {
    translation,
    staleTranslation,
    displayTranslation,
    translationOutdated: !current && !!displayTranslation,
  };
}

export function visibleTranslationJob(
  source: TranslationSource,
  jobs: readonly Job[]
): Job | undefined {
  return resolveSceneTranslations(source, jobs).displayTranslation;
}
