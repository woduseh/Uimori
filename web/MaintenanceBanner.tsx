import { formatNumber } from './format.js';

import { useEffect, useState } from 'react';
import { type MaintenanceStatus, selfHostEndpoints } from '#contracts';
import { callEndpoint, knownMaintenance, maintenanceChangedEvent } from './api.js';
import { NoticeBanner } from './NoticeBanner.js';

type Maintenance = MaintenanceStatus & { activeWork?: number };

export function MaintenanceBanner() {
  const [state, setState] = useState<Maintenance | null>(knownMaintenance);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const next = await callEndpoint(selfHostEndpoints.readMaintenance);
        if (!alive) return;
        setState(next);
        if (next.status === 'closed') timer = setTimeout(() => void refresh(), 15_000);
      } catch {}
    };
    const changed = () => {
      clearTimeout(timer);
      const known = knownMaintenance();
      setState(known);
      if (known?.status === 'closed') void refresh();
    };
    if (knownMaintenance()?.status === 'closed') void refresh();
    window.addEventListener(maintenanceChangedEvent, changed);
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener(maintenanceChangedEvent, changed);
    };
  }, []);
  if (!state || state.status !== 'closed') return null;
  return (
    <NoticeBanner label={'유지보수 안내'} className="maintenance-banner">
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
