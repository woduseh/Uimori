import { narrativeEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { detectPublicSecretOverlap } from '../../../core/narrative-overlap.js';
import type { PackageImage } from '../../../core/package-images.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedTabs } from '../../ui/SegmentedControl.js';
import { CastIcon, RelationIcon, SecretIcon } from '../../ui/ui-icons.js';
import { OVERLAP_FIELD_LABELS } from '../story/narrative-labels.js';
import { EntityDetailPanel } from './EntityDetailPanel.js';
import { EntityEpistemicsPanel } from './EntityEpistemicsPanel.js';
import { EntityRelationsPanel } from './EntityRelationsPanel.js';
import './narrative-studio.css';

type GraphTab = 'entities' | 'relations' | 'epistemics';

export function EntityGraphEditor({
  contentId,
  isNativeWork,
  images,
  onGraphMutated,
  onDirtyChange,
}: {
  contentId: string;
  isNativeWork: boolean;
  images: readonly PackageImage[];
  onGraphMutated: (
    contentRevision: number,
    options?: { deletedEntityId?: string }
  ) => Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<GraphTab>('entities');
  const [overlapDismissedKey, setOverlapDismissedKey] = useState<string | null>(null);
  const [entitiesDirty, setEntitiesDirty] = useState(false);
  const [relationsDirty, setRelationsDirty] = useState(false);
  const [epistemicsDirty, setEpistemicsDirty] = useState(false);

  const anyDirty = entitiesDirty || relationsDirty || epistemicsDirty;
  useEffect(() => {
    onDirtyChange?.(anyDirty);
    return () => onDirtyChange?.(false);
  }, [anyDirty, onDirtyChange]);

  const graphQuery = useQuery({
    queryKey: queryKeys.narrativeGraph(contentId),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: contentId }, signal),
  });

  const graph = graphQuery.data;
  const overlaps = useMemo(
    () => (graph ? detectPublicSecretOverlap(graph.entities, graph.epistemics) : []),
    [graph]
  );
  const overlapKey = useMemo(
    () =>
      overlaps.map((w) => `${w.entityId}:${w.field}:${w.epistemicId}:${w.matchedTerm}`).join('|'),
    [overlaps]
  );

  async function handleMutated(
    contentRevision: number,
    options?: { deletedEntityId?: string }
  ): Promise<void> {
    await onGraphMutated(contentRevision, options);
    await queryClient.invalidateQueries({ queryKey: queryKeys.narrativeGraph(contentId) });
  }

  if (graphQuery.isPending) {
    return (
      <LoadingState presentation="region" loading label="인물과 세계 정보를 불러오는 중이에요…" />
    );
  }

  if (graphQuery.isError || !graph) {
    return (
      <LoadingState
        presentation="region"
        loading={false}
        error={toUiMessage(graphQuery.error, '인물과 세계 정보를 불러오지 못했어요.')}
        onRetry={() => void graphQuery.refetch()}
      />
    );
  }

  return (
    <section
      className="entity-graph-editor"
      aria-label="인물과 세계"
      data-testid="entity-graph-editor"
    >
      <div className="entity-graph-header">
        <SegmentedTabs
          label="인물과 세계 분류"
          size="compact"
          value={tab}
          tabs={[
            {
              value: 'entities',
              label: '인물과 항목',
              icon: CastIcon,
              count: graph.entities.length > 0 ? graph.entities.length : undefined,
            },
            {
              value: 'relations',
              label: '관계',
              icon: RelationIcon,
              count: graph.relations.length > 0 ? graph.relations.length : undefined,
            },
            {
              value: 'epistemics',
              label: '비밀과 인식',
              icon: SecretIcon,
              count: graph.epistemics.length > 0 ? graph.epistemics.length : undefined,
            },
          ]}
          onChange={setTab}
        />
      </div>

      {overlaps.length > 0 && overlapDismissedKey !== overlapKey && (
        <NoticeBanner
          tone="info"
          label="공개 설정과 비밀 표현 겹침 안내"
          actions={
            <button
              type="button"
              className="secondary"
              onClick={() => setOverlapDismissedKey(overlapKey)}
            >
              {'닫기'}
            </button>
          }
        >
          <p>
            {
              '공개 항목 설명에 엄격 비공개 비밀과 겹치는 표현이 있어요. 의도한 내용이라면 그대로 두셔도 돼요.'
            }
          </p>
          <ul className="entity-graph-overlap-list">
            {overlaps.slice(0, 5).map((warning) => (
              <li
                key={`${warning.entityId}:${warning.field}:${warning.epistemicId}:${warning.matchedTerm}`}
              >
                {`${warning.entityName} (${OVERLAP_FIELD_LABELS[warning.field]}) 항목과 비밀「${graph.epistemics.find((e) => e.id === warning.epistemicId)?.title ?? warning.epistemicSlug}」에 "${warning.matchedTerm}" 표현이 겹쳐요.`}
              </li>
            ))}
          </ul>
        </NoticeBanner>
      )}

      <div hidden={tab !== 'entities'}>
        <EntityDetailPanel
          contentId={contentId}
          entities={graph.entities}
          voiceSeeds={graph.voiceSeeds}
          epistemics={graph.epistemics}
          images={images}
          onMutated={handleMutated}
          onDirtyChange={setEntitiesDirty}
        />
      </div>
      <div hidden={tab !== 'relations'}>
        <EntityRelationsPanel
          contentId={contentId}
          entities={graph.entities}
          relations={graph.relations}
          epistemics={graph.epistemics}
          onMutated={handleMutated}
          onDirtyChange={setRelationsDirty}
        />
      </div>
      <div hidden={tab !== 'epistemics'}>
        <EntityEpistemicsPanel
          contentId={contentId}
          isNativeWork={isNativeWork}
          entities={graph.entities}
          epistemics={graph.epistemics}
          onMutated={handleMutated}
          onDirtyChange={setEpistemicsDirty}
        />
      </div>
    </section>
  );
}
