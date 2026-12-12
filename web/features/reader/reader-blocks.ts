import { type EndpointInput, readerEndpoints, type ReaderPayload } from '#contracts';
import type { ReaderBlockRange } from '../../../core/source-blocks.js';
import type { ReaderResponse } from '../../../core/reader-response.js';
import type { Job, ReaderDetail, TranslationLayout } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';

type WireJob = ReaderResponse['jobs'][number];

function restoreBlocks(blocks: ReaderBlockRange[], fullText: string | undefined) {
  const text = fullText ?? '';
  return blocks.map((block) => ({ ...block, text: text.slice(block.start, block.end) }));
}
function restoreLayout(
  layout: WireJob['translationLayout'],
  fullText: string | undefined
): TranslationLayout | undefined {
  return layout && { ...layout, blocks: restoreBlocks(layout.blocks, fullText) };
}

function restorePrevious({
  translationLayout,
  ...previous
}: NonNullable<WireJob['previousResult']>): NonNullable<Job['previousResult']> {
  return translationLayout
    ? { ...previous, translationLayout: restoreLayout(translationLayout, previous.result.text) }
    : previous;
}

export function restoreReaderBlockText({ sources, ...page }: ReaderPayload): ReaderDetail {
  const { jobs, ...detail } = page as Omit<ReaderResponse, 'sources'>;
  return {
    ...detail,
    sources: sources.map(({ blocks, ...source }) =>
      blocks ? { ...source, blocks: restoreBlocks(blocks, source.text) } : source
    ),
    jobs: jobs.map(
      ({ translationLayout, previousResult, ...job }): Job => ({
        ...job,
        ...(translationLayout && {
          translationLayout: restoreLayout(translationLayout, job.result?.text),
        }),
        ...(previousResult && { previousResult: restorePrevious(previousResult) }),
      })
    ),
  };
}

export async function readReaderPage(
  input: EndpointInput<typeof readerEndpoints.readReader>
): Promise<ReaderDetail> {
  return restoreReaderBlockText(await callEndpoint(readerEndpoints.readReader, input));
}
