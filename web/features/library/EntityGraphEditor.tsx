import { narrativeEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { NarrativeGraph } from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { SegmentedTabs } from '../../ui/SegmentedControl.js';
import { CastIcon, RelationIcon, SecretIcon } from '../../ui/ui-icons.js';
import { EntityDetailPanel, type EntityDetailPanelHandle } from './EntityDetailPanel.js';
import {
  EntityEpistemicsPanel,
  type EntityEpistemicsPanelHandle,
} from './EntityEpistemicsPanel.js';
import { EntityRelationsPanel, type EntityRelationsPanelHandle } from './EntityRelationsPanel.js';
import './narrative-studio.css';
import './studio-redesign.css';

type GraphTab = 'entities' | 'relations' | 'epistemics';

export type GraphMutationOptions = {
  deletedEntityId?: string;
  deletedEpistemicId?: string;
  patchGraph?: (current: NarrativeGraph) => NarrativeGraph;
};

export type EntityGraphEditorHandle = {
  saveAll: () => Promise<boolean>;
};

export function EntityGraphEditor({
  ref,
  contentId,
  isNativeWork,
  images,
  onGraphMutated,
  onDirtyChange,
}: {
  ref?: Ref<EntityGraphEditorHandle>;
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
  const entitiesRef = useRef<EntityDetailPanelHandle>(null);
  const relationsRef = useRef<EntityRelationsPanelHandle>(null);
  const epistemicsRef = useRef<EntityEpistemicsPanelHandle>(null);

  const anyDirty = entitiesDirty || relationsDirty || epistemicsDirty;
  useEffect(() => {
    onDirtyChange?.(anyDirty);
    return () => onDirtyChange?.(false);
  }, [anyDirty, onDirtyChange]);

  useImperativeHandle(ref, () => ({
    saveAll: async () => {
      if (entitiesRef.current && !(await entitiesRef.current.saveDirty())) {
        setTab('entities');
        return false;
      }
      if (relationsRef.current && !(await relationsRef.current.saveDirty())) {
        setTab('relations');
        return false;
      }
      if (epistemicsRef.current && !(await epistemicsRef.current.saveDirty())) {
        setTab('epistemics');
        return false;
      }
      return true;
    },
  }));

  const graphQuery = useQuery({
    queryKey: queryKeys.narrativeGraph(contentId),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: contentId }, signal),
  });

  const graph = graphQuery.data;

  async function handleMutated(
    contentRevision: number,
    options?: GraphMutationOptions
  ): Promise<void> {
    const graphKey = queryKeys.narrativeGraph(contentId);
    if (options?.patchGraph) {
      await queryClient.cancelQueries({ queryKey: graphKey });
    }
    await onGraphMutated(contentRevision, options);
    if (options?.patchGraph) {
      queryClient.setQueryData<NarrativeGraph>(graphKey, (current) =>
        current ? options.patchGraph!(current) : current
      );
    } else {
      await queryClient.invalidateQueries({ queryKey: graphKey });
    }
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

      <div hidden={tab !== 'entities'}>
        <EntityDetailPanel
          ref={entitiesRef}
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
          ref={relationsRef}
          contentId={contentId}
          entities={graph.entities}
          relations={graph.relations}
          epistemics={graph.epistemics}
          images={images}
          onMutated={handleMutated}
          onDirtyChange={setRelationsDirty}
        />
      </div>
      <div hidden={tab !== 'epistemics'}>
        <EntityEpistemicsPanel
          ref={epistemicsRef}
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
