import { narrativeEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import type { PackageImage } from '../../../core/package-images.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { SegmentedTabs } from '../../ui/SegmentedControl.js';
import { CastIcon, RelationIcon, SecretIcon } from '../../ui/ui-icons.js';
import { EntityDetailPanel } from './EntityDetailPanel.js';
import { EntityEpistemicsPanel } from './EntityEpistemicsPanel.js';
import { EntityRelationsPanel } from './EntityRelationsPanel.js';
import './narrative-studio.css';
import './studio-redesign.css';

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
    options?: { deletedEntityId?: string; deletedEpistemicId?: string }
  ) => Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<GraphTab>('entities');
  const [entitiesDirty, setEntitiesDirty] = useState(false);
  const [relationsDirty, setRelationsDirty] = useState(false);
  const [epistemicsDirty, setEpistemicsDirty] = useState(false);
  const tabsId = useId();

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

  async function handleMutated(
    contentRevision: number,
    options?: { deletedEntityId?: string; deletedEpistemicId?: string }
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
              id: `${tabsId}-tab-entities`,
              controls: tab === 'entities' ? `${tabsId}-panel-entities` : undefined,
            },
            {
              value: 'relations',
              label: '관계',
              icon: RelationIcon,
              count: graph.relations.length > 0 ? graph.relations.length : undefined,
              id: `${tabsId}-tab-relations`,
              controls: tab === 'relations' ? `${tabsId}-panel-relations` : undefined,
            },
            {
              value: 'epistemics',
              label: '비밀과 인식',
              icon: SecretIcon,
              count: graph.epistemics.length > 0 ? graph.epistemics.length : undefined,
              id: `${tabsId}-tab-epistemics`,
              controls: tab === 'epistemics' ? `${tabsId}-panel-epistemics` : undefined,
            },
          ]}
          onChange={setTab}
        />
      </div>

      <div
        id={`${tabsId}-panel-entities`}
        role="tabpanel"
        aria-labelledby={`${tabsId}-tab-entities`}
        hidden={tab !== 'entities'}
      >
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
      <div
        id={`${tabsId}-panel-relations`}
        role="tabpanel"
        aria-labelledby={`${tabsId}-tab-relations`}
        hidden={tab !== 'relations'}
      >
        <EntityRelationsPanel
          contentId={contentId}
          entities={graph.entities}
          relations={graph.relations}
          epistemics={graph.epistemics}
          images={images}
          onMutated={handleMutated}
          onDirtyChange={setRelationsDirty}
        />
      </div>
      <div
        id={`${tabsId}-panel-epistemics`}
        role="tabpanel"
        aria-labelledby={`${tabsId}-tab-epistemics`}
        hidden={tab !== 'epistemics'}
      >
        <EntityEpistemicsPanel
          contentId={contentId}
          isNativeWork={isNativeWork}
          entities={graph.entities}
          epistemics={graph.epistemics}
          images={images}
          onMutated={handleMutated}
          onDirtyChange={setEpistemicsDirty}
        />
      </div>
    </section>
  );
}
