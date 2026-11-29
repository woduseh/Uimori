import { useQuery } from '@tanstack/react-query';
import { api } from './api.js';
import { queryKeys } from './lib/query-client.js';

export function useTestMode() {
  const query = useQuery<{ testMode?: boolean }>({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => api<{ testMode?: boolean }>('/health', undefined, 'GET', signal),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
  return query.data?.testMode === true;
}
