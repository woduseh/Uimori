import { type MaintenanceStatus, selfHostEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { callEndpoint, knownMaintenance, maintenanceChangedEvent } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import './maintenance-banner.css';

type Maintenance = MaintenanceStatus & { activeWork?: number };

export function MaintenanceBanner() {
  const queryClient = useQueryClient();
  const [known, setKnown] = useState<Maintenance | null>(knownMaintenance);

  useEffect(() => {
    const changed = () => {
      const next = knownMaintenance();
      setKnown(next);
      if (next?.status === 'closed') {
        void queryClient.invalidateQueries({ queryKey: queryKeys.maintenance });
      } else {
        queryClient.setQueryData(queryKeys.maintenance, next ?? null);
      }
    };
    window.addEventListener(maintenanceChangedEvent, changed);
    return () => window.removeEventListener(maintenanceChangedEvent, changed);
  }, [queryClient]);

  const closed = known?.status === 'closed';
  const query = useQuery<Maintenance | null>({
    queryKey: queryKeys.maintenance,
    queryFn: ({ signal }) => callEndpoint(selfHostEndpoints.readMaintenance, {}, signal),
    enabled: closed,
    refetchInterval: (current) =>
      (current.state.data ?? known)?.status === 'closed' ? 15_000 : false,
    refetchOnWindowFocus: false,
    retry: 0,
  });

  const state = closed ? (query.data ?? known) : known;
  if (!state || state.status !== 'closed') return null;
  return (
    <NoticeBanner
      label={'유지보수 안내'}
      className="maintenance-banner"
      announcement={'유지보수 중이에요. 새 저장과 생성을 잠시 받지 않아요.'}
    >
      <strong>{'유지보수 중이에요.'}</strong> {'새 저장과 생성을 잠시 받지 않아요.'}
      <details>
        <summary>{'자세히'}</summary>
        <p>
          {
            '읽기와 진행 중인 작업의 취소는 사용할 수 있어요. 작성 중인 내용은 유지해요. 가져오기도 잠시 중단해요.'
          }
          {!!state.activeWork &&
            `진행 중인 작업이 ${formatNumber(Number(state.activeWork))}개 있어요.`}
        </p>
      </details>
    </NoticeBanner>
  );
}
