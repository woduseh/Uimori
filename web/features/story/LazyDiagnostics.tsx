import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys, type RecordSource } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';

export function LazyDiagnostics<T>({
  source,
  revision,
  title,
  initiallyOpen = false,
  disclosure = true,
  actions,
  children,
}: {
  source: RecordSource<T>;
  revision: number | string;
  title: ReactNode;
  initiallyOpen?: boolean;
  disclosure?: boolean;
  actions?: ReactNode;
  children: (value: T) => ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const expanded = !disclosure || open;
  const query = useQuery<T>({
    queryKey: queryKeys.record(source.key, revision),
    queryFn: ({ signal }) => source.load(signal),
    enabled: expanded,
  });
  const value = query.data ?? null;
  const error = query.error ? toUiMessage(query.error) : null;
  const retry = () => {
    void query.refetch();
  };
  useEffect(() => {
    setOpen(initiallyOpen);
  }, [initiallyOpen]);
  const content = (
    <>
      {actions && <div className="form-actions">{actions}</div>}
      {expanded && (error || value === null) && (
        <LoadingState
          presentation="inline"
          loading={!error}
          error={error}
          label={'상세를 불러오는 중이에요…'}
          onRetry={retry}
        />
      )}
      {expanded && value !== null && children(value)}
    </>
  );
  return disclosure ? (
    <details
      className="inspector"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{title}</summary>
      {content}
    </details>
  ) : (
    <div className="inspector">{content}</div>
  );
}
