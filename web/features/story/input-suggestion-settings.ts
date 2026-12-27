import {
  personalWorkspaceEndpoints as endpoints,
  type InputSuggestionSettings,
  type InputSuggestionStats,
} from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { callEndpoint } from '../../lib/api.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { useAction } from '../../lib/useAction.js';

export function useInputSuggestionSettings() {
  return useQuery({
    queryKey: queryKeys.inputSuggestionSettings,
    queryFn: ({ signal }) => callEndpoint(endpoints.readInputSuggestionSettings, {}, signal),
  });
}

export function useSaveInputSuggestionSettings() {
  const action = useAction();
  const save = (settings: InputSuggestionSettings) =>
    action.run(async () => {
      const { revision, ...fields } = settings;
      const saved = await callEndpoint(endpoints.updateInputSuggestionSettings, {
        ...fields,
        expectedRevision: revision,
      });
      appQueryClient.setQueryData(queryKeys.inputSuggestionSettings, saved);
      return true;
    });
  return { save, busy: action.busy, error: action.error };
}

// This is deliberately best effort. A failed counter update must never block an edit
// or cause a paid request to be repeated. The event name is the entire payload.
export function recordSuggestionEvent(event: keyof InputSuggestionStats) {
  void callEndpoint(endpoints.recordInputSuggestionEvent, { event })
    .then(() => appQueryClient.invalidateQueries({ queryKey: queryKeys.inputSuggestionStats }))
    .catch(() => undefined);
}
