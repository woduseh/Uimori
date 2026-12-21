import { ILLUSTRATION_MAX_PER_SOURCE } from '#contracts';
import type { SelectedIllustrationMoment } from '../../core/illustration-storyboard.js';
import { helperSceneSource } from './helper-scene-tools.js';
import { reserveSelectedIllustrations } from '../illustration/illustrations.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, record, text } from '../request-validation.js';
import type { Source, Store } from '../store.js';

export const HELPER_ILLUSTRATION_MOMENTS_MAX = ILLUSTRATION_MAX_PER_SOURCE;

export function generateHelperIllustrations(
  store: Store,
  chatId: string,
  args: Record<string, unknown>,
  options: { testMode?: boolean } = {}
) {
  fields(args, ['moments']);
  if (!Array.isArray(args.moments) || !args.moments.length)
    throw new HttpError(400, 'Select at least one illustration moment.');
  if (args.moments.length > HELPER_ILLUSTRATION_MOMENTS_MAX)
    throw new HelperToolError(
      400,
      'ILLUSTRATION_MOMENTS_LIMIT',
      `Queue at most ${HELPER_ILLUSTRATION_MOMENTS_MAX} pictures per call.`
    );
  const moments = args.moments;
  return store.transaction(() => {
    const ancestry = new Set(
      store.history(store.chat(chatId).headRevision).map((item) => item.revision)
    );
    const groups = new Map<
      string,
      { source: Source; selectedMoments: SelectedIllustrationMoment[] }
    >();
    for (const raw of moments) {
      const moment = record(raw);
      fields(moment, [
        'sourceId',
        'expectedSourceHash',
        'startAnchor',
        'endAnchor',
        'focus',
        'direction',
      ]);
      const sourceId = text(moment.sourceId, 'source ID', 100);
      let group = groups.get(sourceId);
      if (!group) {
        group = {
          source: helperSceneSource(store, chatId, sourceId, ancestry),
          selectedMoments: [],
        };
        groups.set(sourceId, group);
      }
      if (text(moment.expectedSourceHash, 'source hash', 64) !== group.source.hash)
        throw new HelperToolError(409, 'ILLUSTRATION_SOURCE_CHANGED');
      const direction =
        moment.direction === undefined
          ? ''
          : text(moment.direction, 'illustration direction', 8000, true).trim();
      group.selectedMoments.push({
        startAnchor: text(moment.startAnchor, 'start anchor', 150),
        endAnchor: text(moment.endAnchor, 'end anchor', 150),
        focus: text(moment.focus, 'illustration focus', 8000),
        ...(direction ? { direction } : {}),
      });
    }
    const plans = Array.from(groups.values(), ({ source, selectedMoments }) => {
      const jobs = reserveSelectedIllustrations(store, source, selectedMoments, options);
      return {
        sourceId: source.id,
        revision: source.editRevision ?? 0,
        focus: selectedMoments[0].focus,
        jobId: jobs[0].id,
        jobIds: jobs.map((job) => job.id),
        count: jobs.length,
      };
    });
    return { chatId, plans, count: moments.length };
  });
}
