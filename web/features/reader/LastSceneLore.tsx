import { readerEndpoints } from '#contracts';

import type { LastSceneLoreDetail } from '../../../core/scene-usage.js';
import { LazyDiagnostics } from '../story/LazyDiagnostics.js';
import { endpointRecord, type RecordSource } from '../../lib/query-client.js';
import { RequestLoreView } from '../providers/AttemptInspector.js';

export function LastSceneLore({
  chatId,
  headRevision,
}: {
  chatId: string;
  headRevision: string | null;
}) {
  return (
    <section aria-label={'마지막 장면에 포함된 로어'}>
      <LazyDiagnostics<LastSceneLoreDetail>
        source={
          endpointRecord(readerEndpoints.readLastSceneLore, {
            chatId,
          }) as RecordSource<LastSceneLoreDetail>
        }
        revision={headRevision ?? ''}
        title={'포함 기록'}
        initiallyOpen
        disclosure={false}
      >
        {(detail) =>
          detail.sourceRevision === null ? (
            <p>{'아직 완성된 장면이 없어요.'}</p>
          ) : (
            <RequestLoreView lore={detail.lore} heading={false} />
          )
        }
      </LazyDiagnostics>
    </section>
  );
}
