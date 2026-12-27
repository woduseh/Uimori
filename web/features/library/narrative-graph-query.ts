import { narrativeEndpoints } from '#contracts';
import { queryOptions } from '@tanstack/react-query';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';

export function narrativeGraphQuery(contentId: string) {
  return queryOptions({
    queryKey: queryKeys.narrativeGraph(contentId),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: contentId }, signal),
  });
}
