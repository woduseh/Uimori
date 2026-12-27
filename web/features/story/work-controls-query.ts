import { chatEndpoints } from '#contracts';
import { queryOptions } from '@tanstack/react-query';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';

export function workControlsQuery(chatId: string) {
  return queryOptions({
    queryKey: queryKeys.workControls(chatId),
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readWorkControls, { chatId }, signal),
  });
}
