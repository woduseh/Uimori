import { useEffect } from 'react';

export const idleGraphPanel = { dirty: false, busy: false };
export type GraphPanelReporter = (status: typeof idleGraphPanel) => void;

export function useGraphPanelStatus(report: GraphPanelReporter, dirty: boolean, busy: boolean) {
  useEffect(() => {
    report({ dirty, busy });
    return () => report(idleGraphPanel);
  }, [report, dirty, busy]);
}
