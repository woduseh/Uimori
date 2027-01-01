import { narrativeEndpoints } from '#contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { Badge } from '../../ui/Badge.js';
import { InlineMarkdown } from '../../ui/InlineMarkdown.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { DisplayIcon, VoiceIcon } from '../../ui/ui-icons.js';
import { koreanSubjectParticle } from '../reader/scene-ledger-strip-model.js';
import {
  DISCLOSURE_POLICY_LABELS,
  formatVoiceChannelLabel,
  HOLDER_STATE_LABELS,
} from './narrative-labels.js';
import './narrative-eyes-panel.css';

export function NarrativeEyesPanel({
  chatId,
  botId,
  defaultEntityId,
  anchorSourceId,
  anchorPoint,
  collapsible = false,
  foldTestId,
}: {
  chatId: string;
  botId?: string;
  defaultEntityId?: string;
  anchorSourceId?: string | null;
  anchorPoint?: string | null;
  collapsible?: boolean;
  foldTestId?: string;
}) {
  const [expanded, setExpanded] = useState(false);

  const graphQuery = useQuery({
    queryKey: queryKeys.narrativeGraph(botId ?? ''),
    queryFn: ({ signal }) => callEndpoint(narrativeEndpoints.readGraph, { id: botId! }, signal),
    enabled: Boolean(botId),
  });
  const characters = useMemo(
    () => (graphQuery.data?.entities ?? []).filter((e) => !e.archived && e.kind === 'character'),
    [graphQuery.data]
  );

  const [selectedEntityId, setSelectedEntityId] = useState<string>(defaultEntityId ?? '');
  const [followAnchor, setFollowAnchor] = useState(true);

  useEffect(() => {
    if (!characters.length) return;
    if (selectedEntityId && characters.some((c) => c.id === selectedEntityId)) return;
    if (defaultEntityId && characters.some((c) => c.id === defaultEntityId)) {
      setSelectedEntityId(defaultEntityId);
      return;
    }
    setSelectedEntityId(characters[0]!.id);
  }, [characters, defaultEntityId, selectedEntityId]);

  const effectiveEntityId =
    selectedEntityId && characters.some((c) => c.id === selectedEntityId)
      ? selectedEntityId
      : (characters[0]?.id ?? '');
  const effectiveAnchorId = followAnchor && anchorSourceId ? anchorSourceId : undefined;

  const eyesQuery = useQuery({
    queryKey: queryKeys.narrativeEyes(chatId, effectiveEntityId, effectiveAnchorId),
    queryFn: ({ signal }) =>
      callEndpoint(
        narrativeEndpoints.readNarrativeEyes,
        {
          chatId,
          entityId: effectiveEntityId,
          ...(effectiveAnchorId ? { anchorSourceId: effectiveAnchorId } : {}),
        },
        signal
      ),
    enabled: Boolean(chatId && effectiveEntityId && (!collapsible || expanded)),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === chatId ? keepPreviousData(previousData) : undefined,
  });

  if (!botId || characters.length === 0) return null;

  const data = eyesQuery.data;
  const error = eyesQuery.error
    ? toUiMessage(eyesQuery.error, '인물의 시선 정보를 불러오지 못했어요.')
    : null;

  const panelContent = (
    <section
      className={collapsible ? 'narrative-eyes-panel is-embedded' : 'narrative-eyes-panel'}
      aria-label="인물의 눈으로 보기"
      data-testid="narrative-eyes-panel"
    >
      {(!collapsible || anchorSourceId) && (
        <div className="narrative-eyes-head">
          {!collapsible && (
            <span className="narrative-eyes-title">
              <DisplayIcon size={16} aria-hidden="true" />
              <strong>{'인물의 눈으로 보기'}</strong>
            </span>
          )}
          {anchorSourceId && (
            <button
              type="button"
              className="ghost narrative-eyes-scope-toggle"
              data-testid="narrative-eyes-anchor-toggle"
              aria-pressed={followAnchor}
              onClick={() => setFollowAnchor((cur) => !cur)}
            >
              <Badge tone={followAnchor ? 'info' : 'outline'}>
                {followAnchor
                  ? anchorPoint
                    ? `회상: ${anchorPoint}`
                    : '회상 시점 기준'
                  : '현재 시점 기준'}
              </Badge>
            </button>
          )}
        </div>
      )}

      <div className="narrative-eyes-selector">
        <label>
          <span>{'시선 기준 인물'}</span>
          <select
            aria-label="시선 기준 인물"
            data-testid="narrative-eyes-character-select"
            value={effectiveEntityId}
            onChange={(event) => setSelectedEntityId(event.target.value)}
          >
            {characters.map((character) => (
              <option key={character.id} value={character.id}>
                {character.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {eyesQuery.isPending && (
        <LoadingState presentation="inline" label="인물의 인식 상태를 확인하고 있어요…" />
      )}

      {data && (
        <div className="narrative-eyes-body" data-testid="narrative-eyes-body">
          <div className="narrative-eyes-summary">
            {data.epistemicMode !== 'dramatic_irony' && (
              <Badge tone="outline">{DISCLOSURE_POLICY_LABELS[data.epistemicMode]}</Badge>
            )}
            {data.mode === 'flashback' &&
              anchorPoint &&
              data.anchorSourceId === effectiveAnchorId && (
                <Badge tone="info">{`${anchorPoint} 시점`}</Badge>
              )}
            <Badge
              tone={data.hiddenSecretCount > 0 ? 'warning' : 'outline'}
              data-testid="narrative-eyes-hidden-count"
            >
              {`비공개 항목 ${formatNumber(data.hiddenSecretCount)}개`}
            </Badge>
          </div>

          <div className="narrative-eyes-group" data-testid="narrative-eyes-known-facts">
            <h4>{`${data.entityName}${koreanSubjectParticle(data.entityName)} 알고 있는 사실`}</h4>
            {data.knownFacts.length === 0 ? (
              <p className="narrative-eyes-empty">{'아직 확정된 사실이 없어요.'}</p>
            ) : (
              <ul className="narrative-eyes-list">
                {data.knownFacts.map((fact) => (
                  <li key={`${fact.kind}:${fact.id}`}>
                    <Badge tone={fact.kind === 'epistemic' ? 'accent' : 'outline'}>
                      {fact.title}
                    </Badge>
                    <span>
                      <InlineMarkdown text={fact.textMd} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {data.beliefs.length > 0 && (
            <div className="narrative-eyes-group" data-testid="narrative-eyes-beliefs">
              <h4>{'믿고 있거나 의심하는 것'}</h4>
              <ul className="narrative-eyes-list">
                {data.beliefs.map((belief, idx) => (
                  <li key={`${belief.epistemicId ?? 'hidden'}:${idx}`}>
                    <Badge tone="outline">{HOLDER_STATE_LABELS[belief.state]}</Badge>
                    <span>
                      {belief.title ? `${belief.title}: ` : ''}
                      <InlineMarkdown text={belief.perceivedMd} />
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.observableCues.length > 0 && (
            <div className="narrative-eyes-group" data-testid="narrative-eyes-cues">
              <h4>{'겉으로 볼 수 있는 정황'}</h4>
              <ul className="narrative-eyes-list">
                {data.observableCues.map((cue, idx) => (
                  <li key={`${cue.holderEntityId}:${idx}`}>
                    <Badge tone="outline">{cue.holderName}</Badge>
                    <span>
                      <InlineMarkdown
                        text={[cue.observableBehaviorMd, cue.coverStoryMd, cue.permittedCluesMd]
                          .filter(Boolean)
                          .join(' / ')}
                      />
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.activeRelations.length > 0 && (
            <div className="narrative-eyes-group" data-testid="narrative-eyes-relations">
              <h4>{'현재 관계'}</h4>
              <ul className="narrative-eyes-list">
                {data.activeRelations.map((rel) => (
                  <li key={rel.id}>
                    <Badge tone="outline">{`${rel.partnerName} (${rel.relationKind})`}</Badge>
                    <span>
                      <InlineMarkdown text={rel.summaryMd} />
                      {rel.voiceHintMd && (
                        <>
                          {' ('}
                          <InlineMarkdown text={rel.voiceHintMd} />
                          {')'}
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(data.voicePreview.baselineMd || data.voicePreview.selectedSeeds.length > 0) && (
            <div className="narrative-eyes-group" data-testid="narrative-eyes-voice">
              <h4 className="narrative-eyes-voice-head">
                <VoiceIcon size={14} aria-hidden="true" />
                <span>{'이번 장면의 말투'}</span>
              </h4>
              {data.voicePreview.baselineMd && (
                <p className="narrative-eyes-voice-base">
                  <InlineMarkdown text={data.voicePreview.baselineMd} />
                </p>
              )}
              {data.voicePreview.selectedSeeds.length > 0 && (
                <ul className="narrative-eyes-list">
                  {data.voicePreview.selectedSeeds.map((seed) => (
                    <li key={seed.id}>
                      <Badge tone="outline">{formatVoiceChannelLabel(seed.channel)}</Badge>
                      <span>
                        <InlineMarkdown text={seed.textMd} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );

  if (!collapsible) return panelContent;

  return (
    <details
      className="request-preview-fold"
      data-testid={foldTestId}
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="request-preview-fold-summary">
        <span className="request-preview-fold-title">{'인물의 눈으로 보기'}</span>
        <span className="request-preview-fold-meta">
          {anchorSourceId && anchorPoint
            ? `회상: ${anchorPoint}`
            : `${formatNumber(characters.length)}명`}
        </span>
      </summary>
      {expanded && <div className="request-preview-fold-body">{panelContent}</div>}
    </details>
  );
}
