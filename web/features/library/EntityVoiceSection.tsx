import { narrativeEndpoints } from '#contracts';
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from 'react';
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
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { AddIcon, VoiceIcon } from '../../ui/ui-icons.js';
import { VISIBILITY_KIND_LABELS, formatVoiceChannelLabel } from '../story/narrative-labels.js';

type VoiceSeedDraft = {
  id: string | null;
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
    id: null,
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
    id: seed.id,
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
  onDirtyChange,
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
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [editingSeed, setEditingSeed] = useState<VoiceSeedDraft | null>(null);
  const [seedBusy, setSeedBusy] = useState(false);
  const [seedError, setSeedError] = useState<string | null>(null);
  const seedGenRef = useRef(0);

  useEffect(() => {
    onDirtyChange?.(editingSeed !== null);
    return () => onDirtyChange?.(false);
  }, [editingSeed, onDirtyChange]);

  const hasVoiceData = Boolean(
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
    if (visibility.kind === 'requires-secret' && !visibility.secretId) {
      setSeedError('비밀 연동 가시성을 사용하려면 연동할 비밀을 선택해 주세요.');
      return false;
    }
    const saveGen = seedGenRef.current;
    const seedId = editingSeed.id;
    setSeedBusy(true);
    setSeedError(null);
    try {
      if (seedId === null) {
        const res = await callEndpoint(narrativeEndpoints.createVoiceSeed, {
          id: contentId,
          entityId,
          title: editingSeed.title.trim(),
          channel: editingSeed.channel,
          partnerIds: editingSeed.partnerIds,
          situationTags: editingSeed.situationTags,
          intentTags: editingSeed.intentTags,
          visibility,
          textMd: editingSeed.textMd,
          priority: editingSeed.priority,
        });
        const clean = seedGenRef.current === saveGen;
        if (clean) setEditingSeed(null);
        await onMutated(res.contentRevision);
        onNotice('말투 예문을 추가했어요.');
        return clean;
      } else {
        const res = await callEndpoint(narrativeEndpoints.updateVoiceSeed, {
          id: contentId,
          seedId,
          title: editingSeed.title.trim(),
          channel: editingSeed.channel,
          partnerIds: editingSeed.partnerIds,
          situationTags: editingSeed.situationTags,
          intentTags: editingSeed.intentTags,
          visibility,
          textMd: editingSeed.textMd,
          priority: editingSeed.priority,
        });
        const clean = seedGenRef.current === saveGen;
        if (clean) setEditingSeed(null);
        await onMutated(res.contentRevision);
        onNotice('말투 예문을 저장했어요.');
        return clean;
      }
    } catch (caught) {
      setSeedError(toUiMessage(caught, '예문을 저장하지 못했어요.'));
      return false;
    } finally {
      setSeedBusy(false);
    }
  }

  useImperativeHandle(ref, () => ({
    saveDirty: () => (editingSeed ? saveVoiceSeed() : Promise.resolve(true)),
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
      if (editingSeed?.id === seedId) setEditingSeed(null);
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

        {entityId ? (
          <div className="native-form-stack">
            <div className="entity-subcard-head">
              <strong>{'말투와 문체 예문'}</strong>
              <button
                type="button"
                className="secondary"
                data-testid="voice-seed-add-button"
                disabled={seedBusy}
                onClick={() => {
                  setSeedError(null);
                  setEditingSeed(emptyVoiceSeedDraft());
                }}
              >
                <AddIcon size={16} aria-hidden="true" />
                {'예문 추가'}
              </button>
            </div>

            {seedError && <NoticeBanner tone="error">{seedError}</NoticeBanner>}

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

                <div className="native-work-grid-2">
                  <label>
                    <span>{'가시성'}</span>
                    <select
                      value={editingSeed.visibility.kind}
                      onChange={(event) => {
                        const kind = event.target.value as VisibilityRule['kind'];
                        setEditingSeed((cur) => {
                          if (!cur) return cur;
                          if (kind === 'public') return { ...cur, visibility: { kind: 'public' } };
                          if (kind === 'author-only')
                            return { ...cur, visibility: { kind: 'author-only' } };
                          if (kind === 'known-by')
                            return {
                              ...cur,
                              visibility: { kind: 'known-by', entityIds: [entityId] },
                            };
                          return {
                            ...cur,
                            visibility: {
                              kind: 'requires-secret',
                              secretId: epistemics[0]?.id ?? '',
                            },
                          };
                        });
                      }}
                    >
                      {(['public', 'known-by', 'requires-secret', 'author-only'] as const).map(
                        (kind) => (
                          <option key={kind} value={kind}>
                            {VISIBILITY_KIND_LABELS[kind]}
                          </option>
                        )
                      )}
                    </select>
                  </label>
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
                </div>

                {editingSeed.visibility.kind === 'known-by' &&
                  (() => {
                    const selectedIds = editingSeed.visibility.entityIds;
                    const candidates: { id: string; name: string }[] = [
                      ...(entityId
                        ? [{ id: entityId, name: entityNameById.get(entityId) ?? '현재 항목' }]
                        : []),
                      ...otherEntities.map((entity) => ({ id: entity.id, name: entity.name })),
                      ...selectedIds
                        .filter(
                          (id) =>
                            id !== entityId && !otherEntities.some((entity) => entity.id === id)
                        )
                        .map((id) => ({ id, name: entityNameById.get(id) ?? id })),
                    ];
                    return (
                      <div className="native-form-stack">
                        <span className="entity-helper-text">{'볼 수 있는 인물 (최소 1명)'}</span>
                        <div className="native-chip-picker">
                          {candidates.map((candidate) => {
                            const active = selectedIds.includes(candidate.id);
                            return (
                              <Chip
                                key={candidate.id}
                                aria-pressed={active}
                                onClick={() =>
                                  setEditingSeed((cur) => {
                                    if (!cur || cur.visibility.kind !== 'known-by') return cur;
                                    const nextIds = toggleList(
                                      cur.visibility.entityIds,
                                      candidate.id
                                    );
                                    return {
                                      ...cur,
                                      visibility: { kind: 'known-by', entityIds: nextIds },
                                    };
                                  })
                                }
                              >
                                {candidate.name}
                              </Chip>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}

                {editingSeed.visibility.kind === 'requires-secret' &&
                  (epistemics.length > 0 ? (
                    <label>
                      <span>{'연동 비밀'}</span>
                      <select
                        value={editingSeed.visibility.secretId}
                        onChange={(event) =>
                          setEditingSeed((cur) =>
                            cur
                              ? {
                                  ...cur,
                                  visibility: {
                                    kind: 'requires-secret',
                                    secretId: event.target.value,
                                  },
                                }
                              : cur
                          )
                        }
                      >
                        {epistemics.map((ep) => (
                          <option key={ep.id} value={ep.id}>
                            {ep.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <p className="entity-helper-text">
                      {'비밀과 인식 탭에서 먼저 비밀을 추가한 뒤 연동할 수 있어요.'}
                    </p>
                  ))}

                <label>
                  <span>{'예문 원문'}</span>
                  <textarea
                    rows={4}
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
                    disabled={seedBusy || !editingSeed.textMd.trim()}
                    onClick={() => void saveVoiceSeed()}
                  >
                    {editingSeed.id === null ? '예문 추가' : '예문 저장'}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={seedBusy}
                    onClick={() => {
                      seedGenRef.current += 1;
                      setEditingSeed(null);
                    }}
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
                      onClick={() => {
                        setSeedError(null);
                        setEditingSeed(seedDraftFromItem(seed));
                      }}
                    >
                      {'편집'}
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={seedBusy}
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
    </details>
  );
}
