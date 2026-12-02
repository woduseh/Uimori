import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { promptEndpoints } from '#contracts';
import type { PromptWorkspace } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';

export function usePromptWorkspace() {
  const { data, error, refetch } = useQuery({
    queryKey: queryKeys.promptWorkspace,
    queryFn: ({ signal }) =>
      callEndpoint(promptEndpoints.readWorkspace, {}, signal) as Promise<PromptWorkspace>,
  });
  const refresh = useCallback(async () => {
    await refetch();
  }, [refetch]);
  return {
    workspace: data ?? null,
    error: error ? toUiMessage(error) : null,
    refresh,
  };
}
