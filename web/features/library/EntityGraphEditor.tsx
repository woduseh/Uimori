import { narrativeGraphQuery } from './narrative-graph-query.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { NarrativeGraph } from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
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
import { idleGraphPanel } from './graph-panel-status.js';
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
  onStatusChange,
}: {
  ref?: Ref<EntityGraphEditorHandle>;
  contentId: string;
  isNativeWork: boolean;
  images: readonly PackageImage[];
  onGraphMutated: (
    contentRevision: number,
    options?: { deletedEntityId?: string; deletedEpistemicId?: string }
  ) => Promise<void> | void;
  onStatusChange: (status: { summary: string; busy: boolean }) => void;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<GraphTab>('entities');
  const [entities, setEntities] = useState(idleGraphPanel);
  const [relations, setRelations] = useState(idleGraphPanel);
  const [epistemics, setEpistemics] = useState(idleGraphPanel);
  const entitiesRef = useRef<EntityDetailPanelHandle>(null);
  const relationsRef = useRef<EntityRelationsPanelHandle>(null);
  const epistemicsRef = useRef<EntityEpistemicsPanelHandle>(null);

  useEffect(() => {
    onStatusChange({
      summary: [
        entities.dirty && '인물과 항목',
        relations.dirty && '관계',
        epistemics.dirty && '비밀과 인식',
      ]
        .filter(Boolean)
        .join(', '),
      busy: entities.busy || relations.busy || epistemics.busy,
    });
    return () => onStatusChange({ summary: '', busy: false });
  }, [entities, relations, epistemics, onStatusChange]);

  useImperativeHandle(ref, () => ({
    saveAll: async () => {
      if (!(await entitiesRef.current?.saveDirty())) {
        setTab('entities');
        return false;
      }
      if (!(await relationsRef.current?.saveDirty())) {
        setTab('relations');
        return false;
      }
      if (!(await epistemicsRef.current?.saveDirty())) {
        setTab('epistemics');
        return false;
      }
      return true;
    },
  }));

  const graphQuery = useQuery(narrativeGraphQuery(contentId));

  const graph = graphQuery.data;

  async function handleMutated(
    contentRevision: number,
    options?: GraphMutationOptions
  ): Promise<void> {
    const graphKey = queryKeys.narrativeGraph(contentId);
    const patchGraph = options?.patchGraph;
    if (patchGraph) {
      await queryClient.cancelQueries({ queryKey: graphKey });
      // Make a new row visible before the slower manuscript refresh. An older
      // response must never replace a graph already refreshed by another tab.
      queryClient.setQueryData<NarrativeGraph & { contentRevision: number }>(graphKey, (current) =>
        current && current.contentRevision <= contentRevision
          ? { ...patchGraph(current), contentRevision }
          : current
      );
    }
    await onGraphMutated(contentRevision, options);
    if (!patchGraph) await queryClient.invalidateQueries({ queryKey: graphKey });
  }

  if (graphQuery.isPending) {
    return (
      <LoadingState presentation="region" loading label="인물과 세계 정보를 불러오는 중이에요…" />
    );
  }

  // A background refresh can fail during a document save. Keep the editors
  // mounted so all pending drafts remain available to saveAll and to the user.
  if (!graph) {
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
        {graphQuery.isRefetchError && (
          <LoadingState
            presentation="inline"
            loading={graphQuery.isFetching}
            errorLabel="인물과 세계를 갱신하지 못해 마지막으로 불러온 내용과 편집 중인 초안을 보여줘요."
            error={toUiMessage(graphQuery.error)}
            onRetry={() => void graphQuery.refetch()}
          />
        )}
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
          onStatusChange={setEntities}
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
          onStatusChange={setRelations}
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
          onStatusChange={setEpistemics}
        />
      </div>
    </section>
  );
}
