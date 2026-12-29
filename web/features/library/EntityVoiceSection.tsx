import { narrativeEndpoints } from '#contracts';
import { type Ref, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { type GraphPanelReporter, useGraphPanelStatus } from './graph-panel-status.js';
import {
  VOICE_SEED_CHANNELS,
  type NarrativeEntity,
  type NarrativeEpistemic,
  type NarrativeVoiceSeed,
  type VisibilityRule,
  type VoiceProfile,
  type VoiceSeedChannel,
} from '../../../core/narrative-entities.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Badge } from '../../ui/Badge.js';
import { Chip } from '../../ui/Chip.js';
import { DelimitedListInput } from '../../ui/DelimitedListInput.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { AddIcon, VoiceIcon } from '../../ui/ui-icons.js';
import { VISIBILITY_KIND_LABELS, formatVoiceChannelLabel } from '../story/narrative-labels.js';
import { GraphRowConflictBanner, type GraphRowConflict } from './GraphConflictBanner.js';
import { diffGraphFields, parseGraphConflictError, stableEqual } from './graph-edit-diff.js';
import { VisibilityRuleEditor } from './VisibilityRuleEditor.js';

type VoiceSeedDraft = {
  title: string;
  channel: VoiceSeedChannel;
  partnerIds: string[];
  situationTags: string[];
  intentTags: string[];
  visibility: VisibilityRule;
  textMd: string;
  priority: number;
};

function emptyVoiceSeedDraft(): VoiceSeedDraft {
  return {
    title: '',
    channel: 'dialogue',
    partnerIds: [],
    situationTags: [],
    intentTags: [],
    visibility: { kind: 'public' },
    textMd: '',
    priority: 0,
  };
}

function seedDraftFromItem(seed: NarrativeVoiceSeed): VoiceSeedDraft {
  return {
    title: seed.title,
    channel: seed.channel,
    partnerIds: [...seed.partnerIds],
    situationTags: [...seed.situationTags],
    intentTags: [...seed.intentTags],
    visibility: structuredClone(seed.visibility),
    textMd: seed.textMd,
    priority: seed.priority,
  };
}

function toggleList(list: readonly string[], item: string): string[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

export type EntityVoiceSectionHandle = {
  saveDirty: () => Promise<boolean>;
};

export function EntityVoiceSection({
  ref,
  contentId,
  entityId,
  voiceProfile,
  seeds,
  otherEntities,
  entityNameById,
  epistemics,
  onChangeVoiceProfile,
  onMutated,
  onNotice,
  onStatusChange,
}: {
  ref?: Ref<EntityVoiceSectionHandle>;
  contentId: string;
  entityId: string | null;
  voiceProfile: VoiceProfile;
  seeds: readonly NarrativeVoiceSeed[];
  otherEntities: readonly NarrativeEntity[];
  entityNameById: ReadonlyMap<string, string>;
  epistemics: readonly NarrativeEpistemic[];
  onChangeVoiceProfile: (updater: (current: VoiceProfile) => VoiceProfile) => void;
  onMutated: (contentRevision: number) => Promise<void>;
  onNotice: (message: string) => void;
  onStatusChange: GraphPanelReporter;
}) {
  const [editingSeed, setEditingSeed] = useState<VoiceSeedDraft | null>(null);
  const [seedBusy, setSeedBusy] = useState(false);
  const [seedError, setSeedError] = useState<string | null>(null);
  const [baseSeed, setBaseSeed] = useState<NarrativeVoiceSeed | null>(null);
  const [conflict, setConflict] = useState<GraphRowConflict<VoiceSeedDraft> | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<{ seed: NarrativeVoiceSeed | null } | null>(
    null
  );
  const seedText = useRef<HTMLTextAreaElement>(null);
  const initialSeed = useMemo(
    () => (baseSeed ? seedDraftFromItem(baseSeed) : emptyVoiceSeedDraft()),
    [baseSeed]
  );
  const dirty = Boolean(editingSeed && !stableEqual(editingSeed, initialSeed));

  useGraphPanelStatus(onStatusChange, dirty, seedBusy);

  function openSeed(seed: NarrativeVoiceSeed | null) {
    setSeedError(null);
    setConflict(null);
    setBaseSeed(seed);
    setEditingSeed(seed ? seedDraftFromItem(seed) : emptyVoiceSeedDraft());
  }

  function requestSeed(seed: NarrativeVoiceSeed | null) {
    if (editingSeed && seed?.id === baseSeed?.id) {
      seedText.current?.focus();
    } else if (dirty) {
      setPendingSwitch({ seed });
    } else {
      openSeed(seed);
    }
  }

  function closeSeed() {
    setEditingSeed(null);
    setBaseSeed(null);
    setConflict(null);
    setSeedError(null);
  }

  function formatSeedField(field: keyof VoiceSeedDraft, row: VoiceSeedDraft) {
    const names = (ids: string[]) => ids.map((id) => entityNameById.get(id) ?? id).join(', ');
    if (field === 'channel') return formatVoiceChannelLabel(row.channel);
    if (field === 'partnerIds') return names(row.partnerIds);
    if (field === 'visibility') {
      const rule = row.visibility;
      const label = VISIBILITY_KIND_LABELS[rule.kind];
      if (rule.kind === 'known-by') return `${label} (${names(rule.entityIds)})`;
      if (rule.kind === 'requires-secret') {
        return `${label} (${epistemics.find((ep) => ep.id === rule.secretId)?.title ?? rule.secretId})`;
      }
      return label;
    }
    return String(row[field]);
  }

  const hasVoiceData = Boolean(
    editingSeed ||
      voiceProfile.baselineMd?.trim() ||
      voiceProfile.interiorityMd?.trim() ||
      voiceProfile.addressFormsMd?.trim() ||
      voiceProfile.avoidanceMd?.trim() ||
      seeds.length > 0
  );

  async function saveVoiceSeed(): Promise<boolean> {
    if (!editingSeed) return true;
    if (!entityId || seedBusy) return false;
    if (!editingSeed.textMd.trim()) {
      setSeedError('예문 본문을 입력해 주세요.');
      return false;
    }
    const visibility: VisibilityRule = editingSeed.visibility;
    if (visibility.kind === 'known-by' && visibility.entityIds.length === 0) {
      setSeedError('특정 인물만 볼 수 있게 하려면 최소 1명의 인물을 선택해 주세요.');
      return false;
    }
    if (
      visibility.kind === 'requires-secret' &&
      !epistemics.some((ep) => ep.id === visibility.secretId)
    ) {
      setSeedError('비밀 연동 가시성을 사용하려면 연동할 비밀을 선택해 주세요.');
      return false;
    }
    const candidate = { ...editingSeed, title: editingSeed.title.trim() };
    const diff = baseSeed ? diffGraphFields(initialSeed, candidate) : null;
    if (diff && !Object.keys(diff.patch).length) {
      closeSeed();
      return true;
    }
    setSeedBusy(true);
    setSeedError(null);
    try {
      const res =
        baseSeed && diff
          ? await callEndpoint(narrativeEndpoints.updateVoiceSeed, {
              id: contentId,
              seedId: baseSeed.id,
              ...diff.patch,
              expectedUpdatedAt: baseSeed.updatedAt,
              baseFields: diff.baseFields,
            })
          : await callEndpoint(narrativeEndpoints.createVoiceSeed, {
              id: contentId,
              entityId,
              ...candidate,
            });
      closeSeed();
      await onMutated(res.contentRevision);
      onNotice(baseSeed ? '말투 예문을 저장했어요.' : '말투 예문을 추가했어요.');
      return true;
    } catch (caught) {
      const info = parseGraphConflictError<NarrativeVoiceSeed>(caught, 'voiceSeed');
      if (info && diff) {
        const latest = seedDraftFromItem(info.latest);
        setBaseSeed(info.latest);
        setEditingSeed({ ...latest, ...diff.patch });
        setConflict({
          conflictingFields: info.conflictingFields,
          latest,
          local: candidate,
          choices: {},
        });
        return false;
      }
      setSeedError(toUiMessage(caught, '예문을 저장하지 못했어요.'));
      return false;
    } finally {
      setSeedBusy(false);
    }
  }

  useImperativeHandle(ref, () => ({
    saveDirty: () => (dirty && !conflict ? saveVoiceSeed() : Promise.resolve(!dirty)),
  }));

  async function deleteVoiceSeedItem(seedId: string) {
    if (seedBusy) return;
    setSeedBusy(true);
    setSeedError(null);
    try {
      const res = await callEndpoint(narrativeEndpoints.deleteVoiceSeed, {
        id: contentId,
        seedId,
      });
      if (baseSeed?.id === seedId) closeSeed();
      await onMutated(res.contentRevision);
      onNotice('말투 예문을 삭제했어요.');
    } catch (caught) {
      setSeedError(toUiMessage(caught, '예문을 삭제하지 못했어요.'));
    } finally {
      setSeedBusy(false);
    }
  }

  return (
    <details className="entity-disclosure studio-disclosure" open={hasVoiceData}>
      <summary>
        <VoiceIcon size={16} aria-hidden="true" />
        <span>{'말투와 문체'}</span>
        {seeds.length > 0 && <Badge tone="outline">{`예문 ${seeds.length}개`}</Badge>}
      </summary>
      <div className="entity-disclosure-body">
        <p className="entity-helper-text">
          {
            '평소 자연스럽게 드러나는 말투 경향과 살아 있는 예문으로 참고돼요. 고정 대본이 아니라 분위기 감각으로 전달돼요.'
          }
        </p>

        <details
          className="entity-projection-subdetails studio-disclosure"
          open={Boolean(
            voiceProfile.baselineMd ||
              voiceProfile.interiorityMd ||
              voiceProfile.addressFormsMd ||
              voiceProfile.avoidanceMd
          )}
        >
          <summary>{'평소 말투와 경향'}</summary>
          <div className="entity-projection-subdetails-body">
            <div className="native-work-grid-2">
              <label>
                <span>{'평소 어조'}</span>
                <textarea
                  rows={3}
                  placeholder="말의 길이, 속도, 습관적인 어감"
                  value={voiceProfile.baselineMd ?? ''}
                  onChange={(event) =>
                    onChangeVoiceProfile((cur) => ({ ...cur, baselineMd: event.target.value }))
                  }
                />
              </label>
              <label>
                <span>{'내면 서술'}</span>
                <textarea
                  rows={3}
                  placeholder="속마음을 정리하는 방식과 시선"
                  value={voiceProfile.interiorityMd ?? ''}
                  onChange={(event) =>
                    onChangeVoiceProfile((cur) => ({ ...cur, interiorityMd: event.target.value }))
                  }
                />
              </label>
              <label>
                <span>{'호칭과 거리감'}</span>
                <textarea
                  rows={3}
                  placeholder="상대에 따른 존댓말과 호칭 변화"
                  value={voiceProfile.addressFormsMd ?? ''}
                  onChange={(event) =>
                    onChangeVoiceProfile((cur) => ({ ...cur, addressFormsMd: event.target.value }))
                  }
                />
              </label>
              <label>
                <span>{'감정 회피 경향'}</span>
                <textarea
                  rows={3}
                  placeholder="당황하거나 숨기고 싶을 때 드러나는 반응"
                  value={voiceProfile.avoidanceMd ?? ''}
                  onChange={(event) =>
                    onChangeVoiceProfile((cur) => ({ ...cur, avoidanceMd: event.target.value }))
                  }
                />
              </label>
            </div>
          </div>
        </details>

        {entityId || editingSeed ? (
          <div className="native-form-stack">
            <div className="entity-subcard-head">
              <strong>{'말투와 문체 예문'}</strong>
              <button
                type="button"
                className="secondary"
                data-testid="voice-seed-add-button"
                disabled={seedBusy || !entityId}
                onClick={() => requestSeed(null)}
              >
                <AddIcon size={16} aria-hidden="true" />
                {'새 예문'}
              </button>
            </div>

            {seedError && <NoticeBanner tone="error">{seedError}</NoticeBanner>}

            {conflict && (
              <GraphRowConflictBanner
                conflict={conflict}
                setConflict={setConflict}
                busy={seedBusy || !entityId}
                labels={{
                  title: '예문 제목',
                  channel: '채널',
                  partnerIds: '대화 상대',
                  situationTags: '상황 태그',
                  intentTags: '의도 태그',
                  visibility: '가시성',
                  priority: '우선순위',
                  textMd: '예문 원문',
                }}
                format={formatSeedField}
                onChange={(fields) => setEditingSeed((cur) => cur && { ...cur, ...fields })}
                onSave={() => void saveVoiceSeed()}
              />
            )}
            {editingSeed && (
              <fieldset
                className="entity-subcard native-form-fieldset"
                data-testid="voice-seed-editor"
                disabled={seedBusy}
              >
                <div className="native-work-grid-2">
                  <label>
                    <span>{'예문 제목 (선택)'}</span>
                    <input
                      type="text"
                      maxLength={200}
                      placeholder="예: 유진에게 괜찮은 척할 때"
                      value={editingSeed.title}
                      onChange={(event) =>
                        setEditingSeed((cur) => (cur ? { ...cur, title: event.target.value } : cur))
                      }
                    />
                  </label>
                  <label>
                    <span>{'채널'}</span>
                    <select
                      value={
                        (VOICE_SEED_CHANNELS as readonly string[]).includes(editingSeed.channel)
                          ? editingSeed.channel
                          : '__custom__'
                      }
                      onChange={(event) => {
                        const val = event.target.value;
                        setEditingSeed((cur) =>
                          cur
                            ? {
                                ...cur,
                                channel: (val === '__custom__'
                                  ? 'custom'
                                  : val) as VoiceSeedChannel,
                              }
                            : cur
                        );
                      }}
                    >
                      {VOICE_SEED_CHANNELS.map((channel) => (
                        <option key={channel} value={channel}>
                          {formatVoiceChannelLabel(channel)}
                        </option>
                      ))}
                      <option value="__custom__">{'직접 입력…'}</option>
                    </select>
                    {!(VOICE_SEED_CHANNELS as readonly string[]).includes(editingSeed.channel) && (
                      <input
                        type="text"
                        aria-label="사용자 정의 채널"
                        maxLength={40}
                        placeholder="예: radio, diary, telepathy"
                        value={editingSeed.channel}
                        onChange={(event) => {
                          const cleaned = event.target.value
                            .toLowerCase()
                            .replace(/[^a-z0-9_-]+/gu, '')
                            .replace(/^[-_]+/gu, '')
                            .slice(0, 40);
                          setEditingSeed((cur) =>
                            cur
                              ? { ...cur, channel: (cleaned || 'custom') as VoiceSeedChannel }
                              : cur
                          );
                        }}
                      />
                    )}
                  </label>
                </div>

                {otherEntities.length > 0 && (
                  <div className="native-form-stack">
                    <span className="entity-helper-text">{'대화 상대 (선택)'}</span>
                    <div className="native-chip-picker">
                      {otherEntities.map((other) => (
                        <Chip
                          key={other.id}
                          aria-pressed={editingSeed.partnerIds.includes(other.id)}
                          onClick={() =>
                            setEditingSeed((cur) =>
                              cur
                                ? { ...cur, partnerIds: toggleList(cur.partnerIds, other.id) }
                                : cur
                            )
                          }
                        >
                          {other.name}
                        </Chip>
                      ))}
                    </div>
                  </div>
                )}

                <div className="native-work-grid-2">
                  <label>
                    <span>{'상황 태그'}</span>
                    <DelimitedListInput
                      placeholder="예: 긴장, 비 오는 날"
                      value={editingSeed.situationTags}
                      onChange={(situationTags) =>
                        setEditingSeed((cur) => (cur ? { ...cur, situationTags } : cur))
                      }
                    />
                  </label>
                  <label>
                    <span>{'의도 태그'}</span>
                    <DelimitedListInput
                      placeholder="예: 안심시키기, 화제 돌리기"
                      value={editingSeed.intentTags}
                      onChange={(intentTags) =>
                        setEditingSeed((cur) => (cur ? { ...cur, intentTags } : cur))
                      }
                    />
                  </label>
                </div>

                <div className="studio-sub-group">
                  <VisibilityRuleEditor
                    key={baseSeed?.id ?? 'new'}
                    value={editingSeed.visibility}
                    entities={[
                      ...(entityId
                        ? [{ id: entityId, name: entityNameById.get(entityId) ?? '현재 항목' }]
                        : []),
                      ...otherEntities.map((entity) => ({ id: entity.id, name: entity.name })),
                      ...(editingSeed.visibility.kind === 'known-by'
                        ? editingSeed.visibility.entityIds
                            .filter(
                              (id) =>
                                id !== entityId && !otherEntities.some((entity) => entity.id === id)
                            )
                            .map((id) => ({ id, name: entityNameById.get(id) ?? id }))
                        : []),
                    ]}
                    epistemics={epistemics}
                    disabled={seedBusy}
                    label="가시성"
                    secretLabel="연동 비밀"
                    defaultKnownByEntityId={entityId || otherEntities[0]?.id}
                    allowIncompleteDraft
                    onChange={(next) => {
                      setSeedError(null);
                      setEditingSeed((cur) => (cur ? { ...cur, visibility: next } : cur));
                    }}
                  />
                </div>

                <label>
                  <span>{'우선순위'}</span>
                  <input
                    type="number"
                    value={editingSeed.priority}
                    onChange={(event) =>
                      setEditingSeed((cur) =>
                        cur
                          ? {
                              ...cur,
                              priority: Number.parseInt(event.target.value || '0', 10) || 0,
                            }
                          : cur
                      )
                    }
                  />
                </label>

                <label>
                  <span>{'예문 원문'}</span>
                  <textarea
                    rows={4}
                    ref={seedText}
                    placeholder="실제 대사나 내면 문장을 자연스럽게 적어 보세요."
                    value={editingSeed.textMd}
                    onChange={(event) =>
                      setEditingSeed((cur) => (cur ? { ...cur, textMd: event.target.value } : cur))
                    }
                  />
                </label>

                <div className="entity-subcard-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={seedBusy || !entityId || !editingSeed.textMd.trim()}
                    onClick={() => void saveVoiceSeed()}
                  >
                    {baseSeed ? '예문 저장' : '예문 추가'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={seedBusy}
                    onClick={closeSeed}
                  >
                    {'취소'}
                  </button>
                </div>
              </fieldset>
            )}

            {seeds.map((seed) => (
              <article
                key={seed.id}
                className="entity-subcard studio-voice-seed-card"
                data-testid="voice-seed-card"
              >
                <div className="entity-subcard-head">
                  <div className="entity-subcard-meta">
                    {seed.title && <strong>{seed.title}</strong>}
                    <Badge tone="outline">{formatVoiceChannelLabel(seed.channel)}</Badge>
                    {seed.partnerIds.map((pid) => (
                      <Badge key={pid} tone="neutral">
                        {`상대: ${entityNameById.get(pid) ?? pid}`}
                      </Badge>
                    ))}
                    {seed.situationTags.map((tag) => (
                      <Badge key={`sit:${tag}`} tone="outline">
                        {tag}
                      </Badge>
                    ))}
                    {seed.intentTags.map((tag) => (
                      <Badge key={`int:${tag}`} tone="outline">
                        {tag}
                      </Badge>
                    ))}
                    {seed.visibility.kind !== 'public' && (
                      <Badge tone="warning">{VISIBILITY_KIND_LABELS[seed.visibility.kind]}</Badge>
                    )}
                  </div>
                  <div className="entity-subcard-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={seedBusy}
                      onClick={() => requestSeed(seed)}
                    >
                      {'편집'}
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={seedBusy || (dirty && baseSeed?.id === seed.id)}
                      onClick={() => void deleteVoiceSeedItem(seed.id)}
                    >
                      {'삭제'}
                    </button>
                  </div>
                </div>
                <p className="entity-subcard-prose">{seed.textMd}</p>
              </article>
            ))}
          </div>
        ) : (
          <p className="entity-helper-text">
            {'항목을 먼저 저장하면 상황별 말투 예문을 추가할 수 있어요.'}
          </p>
        )}
      </div>
      <ConfirmDialog
        open={pendingSwitch !== null}
        title="저장하지 않은 예문 변경이 있어요"
        body="다른 예문으로 이동하면 지금 입력 중인 내용이 사라져요."
        action="저장하지 않고 이동"
        onCancel={() => setPendingSwitch(null)}
        onConfirm={() => {
          if (pendingSwitch) openSeed(pendingSwitch.seed);
          setPendingSwitch(null);
        }}
      />
    </details>
  );
}
