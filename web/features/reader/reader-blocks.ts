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
  input: Omit<
    EndpointInput<typeof readerEndpoints.readReader>,
    'workPresentationHash' | 'illustrationDelta'
  >,
  cached?: ReaderDetail | null
): Promise<ReaderDetail> {
  const previous =
    input.since !== undefined && cached?.chat.id === input.chatId ? cached.reader : undefined;
  const result = restoreReaderBlockText(
    await callEndpoint(readerEndpoints.readReader, {
      ...input,
      workPresentationHash: previous?.workPresentationHash,
      // Only opt in after the server has advertised separate illustration replacement lists.
      illustrationDelta: previous?.illustrationSourceIds !== undefined ? '1' : undefined,
    })
  );
  if (previous && previous.workPresentationHash === result.reader.workPresentationHash) {
    // Older servers only omit aliases, never the work presentation.
    if (previous.workPresentationHash) result.reader.workPresentation = previous.workPresentation;
    result.reader.imageAliases ??= previous.imageAliases;
  }
  return result;
}

export async function readPrefetchedPage(
  input: Pick<EndpointInput<typeof readerEndpoints.readReader>, 'chatId' | 'source' | 'limit'>,
  current?: ReaderDetail
): Promise<ReaderDetail> {
  if (current?.chat.id !== input.chatId || current.reader.navigationUnchanged === undefined)
    return readReaderPage(input);

  // Omit "known" to fetch every scene on the new page. Only the chat-wide data is shared.
  const since = current.reader.cursor;
  const page = await readReaderPage({ ...input, since, navigationCursor: String(since) }, current);
  // The cache and a click that takes over an in-flight prefetch both need a standalone page.
  if (page.reader.navigationUnchanged) {
    page.reader.navigation = current.reader.navigation;
    page.reader.navigationUnchanged = false;
  }
  page.assets ??= current.assets ?? [];
  return page;
}
