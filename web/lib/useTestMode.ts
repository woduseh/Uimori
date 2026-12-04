import { personalWorkspaceEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { callEndpoint } from './api.js';
import { deployedUpdateMonitor } from './app-update.js';
import { queryKeys } from './query-client.js';

export function useTestMode() {
  const query = useQuery<{ testMode?: boolean; buildId?: string; version?: string }>({
    queryKey: queryKeys.health,
    queryFn: async ({ signal }) => {
      const health = await callEndpoint(personalWorkspaceEndpoints.readHealth, undefined, signal);
      deployedUpdateMonitor.observeBuild({ buildId: health.buildId, version: health.version });
      return health;
    },
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
  return query.data?.testMode === true;
}
