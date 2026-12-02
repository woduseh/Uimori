import { personalWorkspaceEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { callEndpoint } from './api.js';
import { queryKeys } from './lib/query-client.js';

export function useTestMode() {
  const query = useQuery<{ testMode?: boolean }>({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => callEndpoint(personalWorkspaceEndpoints.readHealth, undefined, signal),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
  return query.data?.testMode === true;
}
