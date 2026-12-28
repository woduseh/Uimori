import { useState } from 'react';
import type { NarrativeEpistemic, VisibilityRule } from '../../../core/narrative-entities.js';
import { Chip } from '../../ui/Chip.js';
import { VISIBILITY_KIND_LABELS } from '../story/narrative-labels.js';

export type VisibilityEntityOption = {
  id: string;
  name: string;
  archived?: boolean;
};

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

/**
 * Shared editor for VisibilityRule (public | known-by(entityIds[]) | requires-secret | author-only).
 * Intentionally used ONLY for documents, visual assets, and voice seeds — NOT EntityRelationsPanel,
 * whose relation visibility resolves known-by participants from relation endpoints + linked secrets.
 */
export function VisibilityRuleEditor({
  value,
  entities,
  epistemics,
  disabled = false,
  label = '공개 범위',
  selectId,
  selectAriaLabel,
  secretLabel = '연동 비밀',
  secretSelectId,
  secretSelectAriaLabel,
  defaultKnownByEntityId,
  allowIncompleteDraft = false,
  hideUnavailableKinds = false,
  onChange,
}: {
  value: VisibilityRule | undefined;
  entities: readonly VisibilityEntityOption[];
  epistemics: readonly NarrativeEpistemic[];
  disabled?: boolean;
  label?: string;
  selectId?: string;
  selectAriaLabel?: string;
  secretLabel?: string;
  secretSelectId?: string;
  secretSelectAriaLabel?: string;
  defaultKnownByEntityId?: string;
  /** Only for a draft whose save handler validates missing people and secrets. */
  allowIncompleteDraft?: boolean;
  hideUnavailableKinds?: boolean;
  onChange: (next: VisibilityRule) => void;
}) {
  const [hint, setHint] = useState<string | null>(null);
  const effective: VisibilityRule = value ?? { kind: 'public' };
  const entityNameById = new Map(entities.map((entity) => [entity.id, entity.name]));
  // A draft can outlive the linked secret. Never let the browser display
  // the first remaining option as if the author had selected it.
  const linkedSecret =
    effective.kind === 'requires-secret' && epistemics.some((ep) => ep.id === effective.secretId);

  const handleKindChange = (kind: VisibilityRule['kind']) => {
    setHint(null);
    if (kind === 'public') {
      onChange({ kind: 'public' });
      return;
    }
    if (kind === 'author-only') {
      onChange({ kind: 'author-only' });
      return;
    }
    if (kind === 'known-by') {
      const fallbackId = defaultKnownByEntityId ?? entities[0]?.id;
      if (!fallbackId) {
        setHint('인물과 세계 탭에서 먼저 인물을 추가한 뒤 지정할 수 있어요.');
        return;
      }
      onChange({ kind: 'known-by', entityIds: [fallbackId] });
      return;
    }
    const firstSecretId = epistemics[0]?.id;
    if (!firstSecretId) {
      // Keep the requested restriction in the voice draft. Otherwise a user
      // can choose a private rule and still save the example as public.
      if (allowIncompleteDraft) {
        onChange({ kind: 'requires-secret', secretId: '' });
        return;
      }
      setHint('인물과 세계 탭의 비밀과 인식에서 먼저 비밀을 추가해 주세요.');
      return;
    }
    onChange({ kind: 'requires-secret', secretId: firstSecretId });
  };

  const knownByCandidates: VisibilityEntityOption[] =
    effective.kind === 'known-by'
      ? [
          ...entities,
          ...effective.entityIds
            .filter((id) => !entities.some((entity) => entity.id === id))
            .map((id) => ({ id, name: entityNameById.get(id) ?? id })),
        ]
      : [];

  return (
    <>
      <label htmlFor={selectId}>
        <span>{label}</span>
        <select
          id={selectId}
          aria-label={selectAriaLabel}
          disabled={disabled}
          value={effective.kind}
          onChange={(event) => handleKindChange(event.target.value as VisibilityRule['kind'])}
        >
          <option value="public">{VISIBILITY_KIND_LABELS.public}</option>
          {(!hideUnavailableKinds || entities.length > 0 || effective.kind === 'known-by') && (
            <option value="known-by">{VISIBILITY_KIND_LABELS['known-by']}</option>
          )}
          {(!hideUnavailableKinds ||
            epistemics.length > 0 ||
            effective.kind === 'requires-secret') && (
            <option value="requires-secret">{VISIBILITY_KIND_LABELS['requires-secret']}</option>
          )}
          <option value="author-only">{VISIBILITY_KIND_LABELS['author-only']}</option>
        </select>
      </label>

      {hint && (
        <p className="entity-helper-text" role="status">
          {hint}
        </p>
      )}

      {effective.kind === 'known-by' &&
        (knownByCandidates.length > 0 ? (
          <div className="native-chip-picker" role="group" aria-label="인지 인물">
            {knownByCandidates.map((entity) => {
              const pressed = effective.entityIds.includes(entity.id);
              return (
                <Chip
                  key={entity.id}
                  aria-pressed={pressed}
                  disabled={disabled}
                  onClick={() => {
                    const nextIds = toggleId(effective.entityIds, entity.id);
                    if (!allowIncompleteDraft && nextIds.length === 0) {
                      setHint('특정 인물만 공개 조건에는 최소 1명의 인물이 필요해요.');
                      return;
                    }
                    setHint(null);
                    onChange({ kind: 'known-by', entityIds: nextIds });
                  }}
                >
                  {entity.archived ? `${entity.name} (보관됨)` : entity.name}
                </Chip>
              );
            })}
          </div>
        ) : (
          <small className="entity-helper-text">
            {'선택 가능한 활성 인물이 없어요. 공개 범위를 변경하거나 인물 보관을 해제해 주세요.'}
          </small>
        ))}

      {effective.kind === 'requires-secret' &&
        (epistemics.length > 0 ? (
          <label htmlFor={secretSelectId}>
            <span>{secretLabel}</span>
            <select
              id={secretSelectId}
              aria-label={secretSelectAriaLabel}
              disabled={disabled}
              value={linkedSecret ? effective.secretId : ''}
              aria-invalid={!linkedSecret}
              onChange={(event) =>
                onChange({ kind: 'requires-secret', secretId: event.target.value })
              }
            >
              {!linkedSecret && (
                <option value="" disabled>
                  {effective.secretId
                    ? '연결된 비밀이 없어요. 다시 선택해 주세요.'
                    : '비밀을 선택해 주세요.'}
                </option>
              )}
              {epistemics.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.title}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="entity-helper-text">
            {effective.secretId
              ? '연결된 비밀이 없어요. 비밀과 인식에서 비밀을 추가한 뒤 다시 선택해 주세요.'
              : '비밀과 인식에서 먼저 비밀을 추가해 주세요.'}
          </p>
        ))}
    </>
  );
}
