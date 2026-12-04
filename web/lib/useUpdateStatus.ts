import { personalWorkspaceEndpoints, type UpdateStatus } from '#contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { callEndpoint } from './api.js';
import { readOptionalStorage, writeOptionalStorage } from './optional-storage.js';
import { queryKeys } from './query-client.js';
import { storageKeys } from './storage-keys.js';

const dismissListeners = new Set<() => void>();

function readDismissedVersion(): string | null {
  const value = readOptionalStorage('local', storageKeys.dismissedReleaseVersion)?.trim();
  return value || null;
}

function subscribeDismissedVersion(listener: () => void) {
  dismissListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === storageKeys.dismissedReleaseVersion) listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    dismissListeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

export function dismissReleaseVersion(version: string) {
  writeOptionalStorage('local', storageKeys.dismissedReleaseVersion, version.trim());
  for (const listener of [...dismissListeners]) listener();
}

export function useReleaseUpdateStatus() {
  const queryClient = useQueryClient();
  const dismissedVersion = useSyncExternalStore(
    subscribeDismissedVersion,
    readDismissedVersion,
    () => null
  );
  const query = useQuery<UpdateStatus>({
    queryKey: queryKeys.updateStatus,
    queryFn: ({ signal }) =>
      callEndpoint(personalWorkspaceEndpoints.readUpdateStatus, undefined, signal),
    staleTime: 60 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const checkMutation = useMutation({
    mutationFn: () => callEndpoint(personalWorkspaceEndpoints.checkUpdateStatus, undefined),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.updateStatus, next);
    },
  });

  const status = query.data ?? null;
  const hasUpdate = status?.status === 'update-available' && !!status.latestVersion;
  const hasUnseenUpdate = hasUpdate && dismissedVersion !== status.latestVersion;

  return {
    status,
    isLoading: query.isLoading,
    isError: query.isError,
    isChecking: checkMutation.isPending,
    checkError: checkMutation.isError,
    checkNow: () => checkMutation.mutateAsync(),
    dismissedVersion,
    dismissVersion: dismissReleaseVersion,
    hasUpdate,
    hasUnseenUpdate,
  };
}
