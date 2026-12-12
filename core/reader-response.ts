import type { ReaderPayload } from '#contracts';
import type { ReaderBlockRange } from './source-blocks.js';
import type { Job, ReaderDetail, TranslationLayout } from './types.js';

type WireLayout = Omit<TranslationLayout, 'blocks'> & { blocks: ReaderBlockRange[] };
type WireJob = Omit<Job, 'translationLayout' | 'previousResult'> & {
  translationLayout?: WireLayout;
  previousResult?: Omit<NonNullable<Job['previousResult']>, 'translationLayout'> & {
    translationLayout?: WireLayout;
  };
};

export type ReaderResponse = Omit<ReaderDetail, 'sources' | 'jobs'> &
  Pick<ReaderPayload, 'sources' | 'reader'> & { jobs: WireJob[] };
