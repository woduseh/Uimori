import { narrativeEndpoints } from '#contracts';
import {
  type Ref,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  EPISTEMIC_HOLDER_STATES,
  normalizeEntitySlug,
  type DisclosurePolicy,
  type EpistemicHolderState,
  type NarrativeEntity,
  type NarrativeEpistemic,
  type NarrativeEpistemicHolder,
} from '../../../core/narrative-entities.js';
import type { PackageImage } from '../../../core/package-images.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { Badge } from '../../ui/Badge.js';
import { Switch } from '../../ui/BooleanControls.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { TransientNotice } from '../../ui/TransientNotice.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { AddIcon, DeleteIcon, ExpandIcon } from '../../ui/ui-icons.js';
import { DISCLOSURE_POLICY_LABELS, HOLDER_STATE_LABELS } from '../story/narrative-labels.js';
import { EntityAvatar } from './EntityAvatar.js';
import type { GraphMutationOptions } from './EntityGraphEditor.js';
import { type GraphPanelReporter, useGraphPanelStatus } from './graph-panel-status.js';
import { EntityPicker } from './EntityPicker.js';
import { EpistemicDirectory } from './EpistemicDirectory.js';
import {
  GraphConflictBanner,
  GraphRowConflictBanner,
  type GraphRowConflict,
} from './GraphConflictBanner.js';
import {
  diffEpistemicPatch,
  diffGraphFields,
  stableEqual,
  EPISTEMIC_FIELD_LABELS,
  formatEpistemicFieldValue,
  parseGraphConflictError,
  upsertGraphItem,
  type EpistemicPatchCandidate,
  type EpistemicPatchFieldKey,
} from './graph-edit-diff.js';

type EpistemicDraft = {
  id: string | null;
  slug: string;
  slugTouched: boolean;
  subjectEntityId: string;
  title: string;
  truthMd: string;
  revealConditionMd: string;
  disclosurePolicy: DisclosurePolicy;
  defaultRevealed: boolean;
};

type EpistemicConflictState = {
  conflictingFields: EpistemicPatchFieldKey[];
  latest: NarrativeEpistemic;
  localCandidate: EpistemicPatchCandidate;
  choices: Record<string, 'local' | 'server'>;
};

function applyEpistemicFieldToDraft(
  draft: EpistemicDraft,
  field: EpistemicPatchFieldKey,
  source: EpistemicPatchCandidate | NarrativeEpistemic
): EpistemicDraft {
  switch (field) {
    case 'slug':
      return { ...draft, slug: source.slug, slugTouched: true };
    case 'subjectEntityId':
      return { ...draft, subjectEntityId: source.subjectEntityId ?? '' };
    case 'title':
      return { ...draft, title: source.title };
    case 'truthMd':
      return { ...draft, truthMd: source.truthMd };
    case 'revealConditionMd':
      return { ...draft, revealConditionMd: source.revealConditionMd };
    case 'disclosurePolicy':
      return { ...draft, disclosurePolicy: source.disclosurePolicy };
    case 'defaultRevealed':
      return { ...draft, defaultRevealed: source.defaultRevealed };
  }
}

function holderFields(holder: NarrativeEpistemicHolder) {
  const { state, perceivedMd, observableBehaviorMd, coverStoryMd, permittedCluesMd } = holder;
  return { state, perceivedMd, observableBehaviorMd, coverStoryMd, permittedCluesMd };
}

type HolderDraft = ReturnType<typeof holderFields>;

function makeUniqueSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 94)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 88)}-${crypto.randomUUID().slice(0, 8)}`;
}

function emptyEpistemicDraft(takenSlugs: ReadonlySet<string>): EpistemicDraft {
  return {
    id: null,
    slug: makeUniqueSlug(`secret-${crypto.randomUUID().slice(0, 6)}`, takenSlugs),
    slugTouched: false,
    subjectEntityId: '',
    title: '',
    truthMd: '',
    revealConditionMd: '',
    disclosurePolicy: 'dramatic_irony',
    defaultRevealed: false,
  };
}

function draftFromEpistemic(ep: NarrativeEpistemic): EpistemicDraft {
  return {
    id: ep.id,
    slug: ep.slug,
    slugTouched: true,
    subjectEntityId: ep.subjectEntityId ?? '',
    title: ep.title,
    truthMd: ep.truthMd,
    revealConditionMd: ep.revealConditionMd,
    disclosurePolicy: ep.disclosurePolicy,
    defaultRevealed: ep.defaultRevealed,
  };
}

type HolderCardHandle = {
  saveDirty: () => Promise<boolean>;
};

function HolderCard({
  ref,
  entity,
  entityName,
  imagesById,
  holder,
  disclosurePolicy,
  defaultExpanded = false,
  missing,
  busy,
  onSave,
  onDelete,
  onDirtyChange,
}: {
  ref?: Ref<HolderCardHandle>;
  entity?: NarrativeEntity;
  entityName: string;
  imagesById: ReadonlyMap<string, PackageImage>;
  holder: NarrativeEpistemicHolder;
  disclosurePolicy: DisclosurePolicy;
  defaultExpanded?: boolean;
  busy: boolean;
  missing: boolean;
  onSave: (
    base: NarrativeEpistemicHolder,
    candidate: HolderDraft
  ) => Promise<NarrativeEpistemicHolder | null>;
  onDelete: (holderEntityId: string) => Promise<void>;
  onDirtyChange: (holder: NarrativeEpistemicHolder, dirty: boolean) => void;
}) {
  const [edit, setEdit] = useState<{ base: NarrativeEpistemicHolder; draft: HolderDraft } | null>(
    null
  );
  const [conflict, setConflict] = useState<GraphRowConflict<HolderDraft> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const base = edit?.base ?? holder;
  const draft = edit?.draft ?? holderFields(holder);
  const dirty = Boolean(edit && !stableEqual(holderFields(base), draft));
  const latestDraft = useRef(draft);
  latestDraft.current = draft;

  function change(fields: Partial<HolderDraft>) {
    setError(null);
    setEdit({ base, draft: { ...draft, ...fields } });
  }

  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);

  useEffect(() => {
    if (!dirty) return;
    onDirtyChange(base, true);
    return () => onDirtyChange(base, false);
  }, [base, dirty, onDirtyChange]);

  useEffect(() => {
    if (!busy && !dirty && !conflict && edit && holder.updatedAt >= edit.base.updatedAt)
      setEdit(null);
  }, [busy, dirty, conflict, edit, holder]);

  async function save() {
    // The parent serializes saves with a ref. Its busy prop can still be
    // true for a render when save-all advances to the next holder.
    if (missing) return false;
    if (!dirty) {
      setConflict(null);
      return true;
    }
    setError(null);
    try {
      const saved = await onSave(base, draft);
      if (!saved) return false;
      // The holder remains editable in flight. Carry only later keystrokes onto
      // the saved row, which can also contain changes by another editor.
      const later = diffGraphFields(draft, latestDraft.current).patch;
      const merged = { ...holderFields(saved), ...later };
      setConflict(null);
      setEdit({ base: saved, draft: merged });
      return stableEqual(merged, holderFields(saved));
    } catch (caught) {
      const info = parseGraphConflictError<NarrativeEpistemicHolder>(caught, 'holder');
      if (info) {
        const latest = holderFields(info.latest);
        const local = latestDraft.current;
        const { patch } = diffGraphFields(holderFields(base), local);
        setEdit({ base: info.latest, draft: { ...latest, ...patch } });
        setConflict({ conflictingFields: info.conflictingFields, latest, local, choices: {} });
      } else {
        setError(toUiMessage(caught, '인물별 인식을 저장하지 못했어요.'));
      }
      return false;
    }
  }

  useImperativeHandle(ref, () => ({
    saveDirty: () => (conflict ? Promise.resolve(false) : save()),
  }));

  const previewLine =
    draft.perceivedMd.trim() ||
    draft.coverStoryMd.trim() ||
    draft.observableBehaviorMd.trim() ||
    '인식 내용 미작성';

  return (
    <article
      className="entity-holder-card studio-holder-row"
      data-testid="epistemic-holder-card"
      data-expanded={expanded ? 'true' : undefined}
    >
      <div className="studio-holder-bar">
        <button
          type="button"
          className="studio-holder-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <ExpandIcon size={16} className="studio-holder-chevron" aria-hidden="true" />
          <EntityAvatar entity={entity} name={entityName} imagesById={imagesById} size="sm" />
          <span className="studio-holder-summary-copy">
            <strong>{entityName}</strong>
            <span className="studio-holder-preview">{previewLine}</span>
          </span>
        </button>
        <div className="studio-holder-controls">
          <select
            aria-label={`${entityName} 인식 상태`}
            value={draft.state}
            onChange={(event) => change({ state: event.target.value as EpistemicHolderState })}
          >
            {EPISTEMIC_HOLDER_STATES.map((st) => (
              <option key={st} value={st}>
                {HOLDER_STATE_LABELS[st]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="secondary"
            disabled={busy || !dirty || missing}
            onClick={() => void save()}
          >
            {'저장'}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={busy || dirty || missing}
            onClick={() => void onDelete(holder.holderEntityId)}
          >
            {'제거'}
          </button>
        </div>
      </div>

      {missing && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" className="secondary" onClick={() => setConfirmDiscard(true)}>
              {'초안 닫기'}
            </button>
          }
        >
          {'다른 곳에서 이 인식을 삭제했어요. 지금 입력한 내용을 복사한 뒤 초안을 닫아 주세요.'}
        </NoticeBanner>
      )}
      {confirmDiscard && (
        <ConfirmDialog
          open
          title="이 인식의 초안을 닫을까요?"
          body="다른 곳에서 삭제한 인식이라 입력한 내용을 다시 불러올 수 없어요."
          action="초안 닫기"
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={() => {
            setConfirmDiscard(false);
            setEdit(null);
            setConflict(null);
          }}
        />
      )}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
      {conflict && !missing && (
        <GraphRowConflictBanner
          conflict={conflict}
          setConflict={setConflict}
          busy={busy}
          labels={{
            state: '인식 상태',
            perceivedMd: '인물이 믿는 내용',
            observableBehaviorMd: '관찰 가능한 행동',
            coverStoryMd: '겉으로 대는 설명',
            permittedCluesMd: '허용된 단서',
          }}
          format={(field, row) => (field === 'state' ? HOLDER_STATE_LABELS[row.state] : row[field])}
          onChange={change}
          onSave={() => void save()}
        />
      )}
      <details
        className="studio-holder-disclosure"
        open={expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary className="studio-sr-only">{`${entityName} 인식 상세`}</summary>
        <div className="entity-holder-surfaces">
          <label>
            <span>{'인물이 믿는 내용'}</span>
            <textarea
              rows={2}
              placeholder="이 인물이 진실이라고 믿거나 오해하고 있는 내용"
              value={draft.perceivedMd}
              onChange={(event) => change({ perceivedMd: event.target.value })}
            />
          </label>
          <label>
            <span>{'관찰 가능한 행동'}</span>
            <textarea
              rows={2}
              placeholder="다른 인물의 눈에도 보이는 겉모습이나 행동 패턴"
              value={draft.observableBehaviorMd}
              onChange={(event) => change({ observableBehaviorMd: event.target.value })}
            />
          </label>
          <label>
            <span>{'겉으로 대는 설명'}</span>
            <textarea
              rows={2}
              placeholder="질문을 받았을 때 둘러대거나 겉으로 밝히는 이유"
              value={draft.coverStoryMd}
              onChange={(event) => change({ coverStoryMd: event.target.value })}
            />
          </label>
          <label>
            <span>{'허용된 단서'}</span>
            <textarea
              rows={2}
              placeholder="복선으로 비칠 수 있는 작은 단서"
              value={draft.permittedCluesMd}
              onChange={(event) => change({ permittedCluesMd: event.target.value })}
            />
            {disclosurePolicy === 'strict' && (
              <span className="entity-helper-text">
                {'엄격 비공개에서는 생략되고, 단서만 허용에서만 참고돼요.'}
              </span>
            )}
          </label>
        </div>
      </details>
    </article>
  );
}

export type EntityEpistemicsPanelHandle = {
  saveDirty: () => Promise<boolean>;
};

export function EntityEpistemicsPanel({
  ref,
  contentId,
  isNativeWork,
  entities,
  epistemics,
  images = [],
  onMutated,
  onStatusChange,
}: {
  ref?: Ref<EntityEpistemicsPanelHandle>;
  contentId: string;
  isNativeWork: boolean;
  entities: readonly NarrativeEntity[];
  epistemics: readonly NarrativeEpistemic[];
  images?: readonly PackageImage[];
  onMutated: (contentRevision: number, options?: GraphMutationOptions) => Promise<void>;
  onStatusChange: GraphPanelReporter;
}) {
  const detail = useRef<HTMLDivElement>(null);
  const truthId = useId();
  const [selectedId, setSelectedId] = useState<string | '__new__' | null>(
    () => epistemics[0]?.id ?? null
  );
  const takenSlugs = useMemo(() => new Set(epistemics.map((e) => e.slug)), [epistemics]);
  const [draft, setDraft] = useState<EpistemicDraft | null>(() =>
    epistemics[0] ? draftFromEpistemic(epistemics[0]) : null
  );
  const [baseEpistemic, setBaseEpistemic] = useState<NarrativeEpistemic | null>(
    () => epistemics[0] ?? null
  );
  const [conflict, setConflict] = useState<EpistemicConflictState | null>(null);
  const [dirty, setDirty] = useState(false);
  const [dirtyHolders, setDirtyHolders] = useState<Map<string, NarrativeEpistemicHolder>>(
    () => new Map()
  );
  const [newlyAddedHolderKey, setNewlyAddedHolderKey] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<
    { kind: 'epistemic'; ep: NarrativeEpistemic } | { kind: 'new' } | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [holderBusy, setHolderBusy] = useState(false);
  const [addHolderId, setAddHolderId] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const editGenRef = useRef(0);
  const holderBusyRef = useRef(false);
  const holderRefs = useRef(new Map<string, HolderCardHandle>());

  const handleHolderDirtyChange = useMemo(
    () => (holder: NarrativeEpistemicHolder, isHolderDirty: boolean) => {
      setDirtyHolders((prev) => {
        const key = holder.holderEntityId;
        if (prev.get(key) === (isHolderDirty ? holder : undefined)) return prev;
        const next = new Map(prev);
        if (isHolderDirty) next.set(key, holder);
        else next.delete(key);
        return next;
      });
    },
    []
  );

  const anyDirty = dirty || dirtyHolders.size > 0;
  useGraphPanelStatus(onStatusChange, anyDirty, saving || holderBusy);

  const activeEntities = useMemo(() => entities.filter((e) => !e.archived), [entities]);
  const entityById = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const entityNameById = useMemo(() => new Map(entities.map((e) => [e.id, e.name])), [entities]);
  const imagesById = useMemo(() => new Map(images.map((img) => [img.id, img])), [images]);

  const currentEpistemic =
    selectedId && selectedId !== '__new__'
      ? (epistemics.find((e) => e.id === selectedId) ?? null)
      : null;
  const keepMissing = !currentEpistemic && (saving || holderBusy || anyDirty);
  const deletedElsewhere = Boolean(draft?.id && !currentEpistemic && !saving && anyDirty);

  useEffect(() => {
    if (selectedId === '__new__' || keepMissing) return;
    if (!selectedId && epistemics.length > 0) {
      const first = epistemics[0]!;
      setSelectedId(first.id);
      setDraft(draftFromEpistemic(first));
      setBaseEpistemic(first);
      setConflict(null);
      setDirty(false);
      return;
    }
    if (selectedId) {
      const match = currentEpistemic;
      if (!match) {
        const next = epistemics[0] ?? null;
        setSelectedId(next?.id ?? null);
        setDraft(next ? draftFromEpistemic(next) : null);
        setBaseEpistemic(next);
        setConflict(null);
        setDirty(false);
      } else if (!dirtyRef.current) {
        setDraft(draftFromEpistemic(match));
        setBaseEpistemic(match);
        setConflict(null);
      }
    }
  }, [epistemics, selectedId, currentEpistemic, keepMissing]);

  const holders = currentEpistemic?.holders ?? [];
  const presentHolderIds = new Set(holders.map((holder) => holder.holderEntityId));
  const visibleHolders = [
    ...holders,
    ...Array.from(dirtyHolders.values()).filter(
      (holder) => !presentHolderIds.has(holder.holderEntityId)
    ),
  ];
  const availableHolders = useMemo(() => {
    if (!currentEpistemic) return [];
    const existing = new Set(currentEpistemic.holders.map((h) => h.holderEntityId));
    return activeEntities.filter((e) => !existing.has(e.id) && !dirtyHolders.has(e.id));
  }, [activeEntities, currentEpistemic, dirtyHolders]);

  function applyStartNew() {
    editGenRef.current += 1;
    setSelectedId('__new__');
    setDraft(emptyEpistemicDraft(takenSlugs));
    setBaseEpistemic(null);
    setConflict(null);
    setDirty(false);
    setDirtyHolders(new Map());
    setError(null);
    setNotice(null);
  }

  function startNew() {
    if (saving || selectedId === '__new__') return;
    if (anyDirty) {
      setPendingSwitch({ kind: 'new' });
      return;
    }
    applyStartNew();
  }

  function applySelectEpistemic(ep: NarrativeEpistemic) {
    editGenRef.current += 1;
    setSelectedId(ep.id);
    setDraft(draftFromEpistemic(ep));
    setBaseEpistemic(ep);
    setConflict(null);
    setDirty(false);
    setDirtyHolders(new Map());
    setError(null);
    setNotice(null);
    setAddHolderId('');
  }

  function selectEpistemic(ep: NarrativeEpistemic) {
    if (saving || selectedId === ep.id) return;
    if (anyDirty) {
      setPendingSwitch({ kind: 'epistemic', ep });
      return;
    }
    applySelectEpistemic(ep);
  }

  function patchDraft(updater: (current: EpistemicDraft) => EpistemicDraft) {
    editGenRef.current += 1;
    setDraft((current) => (current ? updater(current) : current));
    setDirty(true);
    setError(null);
  }

  async function saveEpistemic(): Promise<boolean> {
    if (!draft) return true;
    if (saving || deletedElsewhere) return false;
    if (!draft.title.trim()) {
      setError('비밀 제목을 입력해 주세요.');
      return false;
    }
    if (!draft.truthMd.trim()) {
      setError('진실 원문을 입력해 주세요.');
      return false;
    }
    const resolvedSlug = draft.slug.trim()
      ? normalizeEntitySlug(draft.slug, 'secret')
      : makeUniqueSlug(
          normalizeEntitySlug(draft.title, `secret-${crypto.randomUUID().slice(0, 6)}`),
          takenSlugs
        );
    const saveGen = editGenRef.current;
    const targetId = draft.id;
    setSaving(true);
    setError(null);
    setNotice(null);
    const candidate: EpistemicPatchCandidate = {
      slug: resolvedSlug,
      subjectEntityId: draft.subjectEntityId || null,
      title: draft.title.trim(),
      truthMd: draft.truthMd,
      revealConditionMd: draft.revealConditionMd,
      disclosurePolicy: draft.disclosurePolicy,
      defaultRevealed: draft.defaultRevealed,
    };
    try {
      if (targetId === null) {
        const res = await callEndpoint(narrativeEndpoints.createEpistemic, {
          id: contentId,
          ...candidate,
        });
        const clean = editGenRef.current === saveGen;
        if (clean) {
          setSelectedId(res.epistemic.id);
          setDraft(draftFromEpistemic(res.epistemic));
          setBaseEpistemic(res.epistemic);
          setConflict(null);
          setDirty(false);
        } else {
          setSelectedId(res.epistemic.id);
          setBaseEpistemic(res.epistemic);
          setDraft((cur) => (cur ? { ...cur, id: res.epistemic.id } : cur));
        }
        await onMutated(res.contentRevision, {
          patchGraph: (graph) => ({
            ...graph,
            epistemics: upsertGraphItem(graph.epistemics, res.epistemic),
          }),
        });
        setNotice(`${res.epistemic.title} 비밀을 추가했어요.`);
        return clean;
      } else {
        const base =
          baseEpistemic && baseEpistemic.id === targetId ? baseEpistemic : currentEpistemic;
        const diff = base
          ? diffEpistemicPatch(base, candidate)
          : {
              patch: candidate,
              baseFields: {} as Partial<EpistemicPatchCandidate>,
              dirtyKeys: Object.keys(candidate) as EpistemicPatchFieldKey[],
            };
        if (diff.dirtyKeys.length === 0) {
          setConflict(null);
          setDirty(false);
          setNotice('변경된 내용이 없어요.');
          return true;
        }
        const res = await callEndpoint(narrativeEndpoints.updateEpistemic, {
          id: contentId,
          epistemicId: targetId,
          ...diff.patch,
          ...(base ? { expectedUpdatedAt: base.updatedAt, baseFields: diff.baseFields } : {}),
        });
        const clean = editGenRef.current === saveGen;
        if (clean) {
          setDraft(draftFromEpistemic(res.epistemic));
          setBaseEpistemic(res.epistemic);
          setConflict(null);
          setDirty(false);
        } else {
          setBaseEpistemic(res.epistemic);
        }
        await onMutated(res.contentRevision, {
          patchGraph: (graph) => ({
            ...graph,
            epistemics: upsertGraphItem(graph.epistemics, res.epistemic),
          }),
        });
        setNotice(`${res.epistemic.title} 비밀을 저장했어요.`);
        return clean;
      }
    } catch (caught) {
      const conflictInfo = parseGraphConflictError<NarrativeEpistemic>(caught, 'epistemic');
      if (conflictInfo && targetId !== null) {
        const latest = conflictInfo.latest;
        const base =
          baseEpistemic && baseEpistemic.id === targetId ? baseEpistemic : currentEpistemic;
        const dirtySet = new Set(
          base ? diffEpistemicPatch(base, candidate).dirtyKeys : Object.keys(candidate)
        );
        setDraft((cur) => {
          if (!cur || cur.id !== targetId) return cur;
          let merged: EpistemicDraft = { ...cur };
          for (const key of Object.keys(candidate) as EpistemicPatchFieldKey[]) {
            if (!dirtySet.has(key)) {
              merged = applyEpistemicFieldToDraft(merged, key, latest);
            }
          }
          return merged;
        });
        setBaseEpistemic(latest);
        const fields = conflictInfo.conflictingFields as EpistemicPatchFieldKey[];
        setConflict({
          conflictingFields: fields,
          latest,
          localCandidate: candidate,
          choices: Object.fromEntries(fields.map((field) => [field, 'local' as const])),
        });
        setDirty(true);
        if (conflictInfo.contentRevision > 0) {
          void onMutated(conflictInfo.contentRevision);
        }
      } else {
        setError(toUiMessage(caught, '비밀을 저장하지 못했어요.'));
      }
      return false;
    } finally {
      setSaving(false);
    }
  }

  function handleChooseConflictField(field: string, choice: 'local' | 'server') {
    if (!conflict) return;
    const key = field as EpistemicPatchFieldKey;
    const source = choice === 'local' ? conflict.localCandidate : conflict.latest;
    editGenRef.current += 1;
    setDraft((cur) => (cur ? applyEpistemicFieldToDraft(cur, key, source) : cur));
    setConflict((cur) => (cur ? { ...cur, choices: { ...cur.choices, [field]: choice } } : cur));
    setDirty(true);
  }

  function handleAdoptServerAll() {
    if (!conflict) return;
    editGenRef.current += 1;
    setDraft(draftFromEpistemic(conflict.latest));
    setBaseEpistemic(conflict.latest);
    setConflict(null);
    setDirty(false);
    setError(null);
    setNotice('서버 최신본으로 불러왔어요.');
  }

  async function deleteCurrentEpistemic() {
    if (!currentEpistemic || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await callEndpoint(narrativeEndpoints.deleteEpistemic, {
        id: contentId,
        epistemicId: currentEpistemic.id,
      });
      setConfirmDelete(false);
      setDirty(false);
      setDirtyHolders(new Map());
      await onMutated(res.contentRevision, { deletedEpistemicId: currentEpistemic.id });
      setNotice(`${currentEpistemic.title} 비밀을 삭제했어요.`);
    } catch (caught) {
      setError(toUiMessage(caught, '비밀을 삭제하지 못했어요.'));
    } finally {
      setSaving(false);
    }
  }

  async function addHolder(holderEntityId: string) {
    if (!currentEpistemic || !holderEntityId || holderBusyRef.current) return;
    holderBusyRef.current = true;
    setHolderBusy(true);
    setError(null);
    try {
      const res = await callEndpoint(narrativeEndpoints.upsertEpistemicHolder, {
        id: contentId,
        epistemicId: currentEpistemic.id,
        holderEntityId,
        state: 'unaware',
        expectedUpdatedAt: null,
      });
      setAddHolderId('');
      setNewlyAddedHolderKey(`${currentEpistemic.id}:${holderEntityId}`);
      await onMutated(res.contentRevision);
      setNotice('인물별 인식을 추가했어요.');
    } catch (caught) {
      setError(toUiMessage(caught, '인물별 인식을 추가하지 못했어요.'));
    } finally {
      holderBusyRef.current = false;
      setHolderBusy(false);
    }
  }

  async function saveHolder(base: NarrativeEpistemicHolder, candidate: HolderDraft) {
    if (!currentEpistemic || holderBusyRef.current) return null;
    const { patch, baseFields } = diffGraphFields(holderFields(base), candidate);
    holderBusyRef.current = true;
    setHolderBusy(true);
    setError(null);
    try {
      const res = await callEndpoint(narrativeEndpoints.upsertEpistemicHolder, {
        id: contentId,
        epistemicId: currentEpistemic.id,
        holderEntityId: base.holderEntityId,
        expectedUpdatedAt: base.updatedAt,
        baseFields,
        ...patch,
      });
      await onMutated(res.contentRevision);
      setNotice('인물별 인식을 저장했어요.');
      return res.holder;
    } finally {
      holderBusyRef.current = false;
      setHolderBusy(false);
    }
  }

  async function deleteHolder(holderEntityId: string) {
    if (!currentEpistemic || holderBusyRef.current) return;
    holderBusyRef.current = true;
    setHolderBusy(true);
    setError(null);
    try {
      const res = await callEndpoint(narrativeEndpoints.deleteEpistemicHolder, {
        id: contentId,
        epistemicId: currentEpistemic.id,
        holderEntityId,
      });
      await onMutated(res.contentRevision);
      setNotice('인물별 인식을 제거했어요.');
    } catch (caught) {
      setError(toUiMessage(caught, '인물별 인식을 제거하지 못했어요.'));
    } finally {
      holderBusyRef.current = false;
      setHolderBusy(false);
    }
  }

  useImperativeHandle(ref, () => ({
    saveDirty: async () => {
      if (dirty && !(await saveEpistemic())) return false;
      for (const id of dirtyHolders.keys()) {
        if (!(await holderRefs.current.get(id)?.saveDirty())) return false;
      }
      return true;
    },
  }));

  const showHybridNotice =
    !isNativeWork && epistemics.some((ep) => ep.disclosurePolicy === 'strict');

  const chooseEpistemic = useStableHandler(selectEpistemic);
  const addEpistemic = useStableHandler(startNew);
  const showIssue = Boolean(error || conflict || deletedElsewhere);
  useLayoutEffect(() => {
    if (selectedId || showIssue) detail.current?.scrollTo({ top: 0 });
  }, [selectedId, showIssue]);

  if (epistemics.length === 0 && !draft) {
    return (
      <div data-testid="entity-graph-epistemics">
        <EmptyState
          className="native-empty"
          title="아직 등록한 비밀이 없어요"
          actions={
            <button type="button" className="primary" onClick={startNew}>
              <AddIcon size={18} aria-hidden="true" />
              {'첫 비밀 추가'}
            </button>
          }
        >
          {
            '인물마다 다르게 알고 있는 사실이나 숨겨 둔 진실을 분리해 두면 시점에 맞춰 자연스럽게 지켜 줘요.'
          }
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="entity-epistemics-shell" data-testid="entity-graph-epistemics">
      {showHybridNotice && (
        <NoticeBanner tone="info" className="native-editor-notice">
          {
            'Risu 카드 원문과 스크립트는 엄격 비공개 경계 밖에서 실행돼요. 비밀 내용은 이 탭에만 분리해 두는 편이 안전해요.'
          }
        </NoticeBanner>
      )}

      <div className="native-editor-split entity-workbench">
        <EpistemicDirectory
          epistemics={epistemics}
          entityById={entityById}
          imagesById={imagesById}
          selectedId={selectedId}
          draftTitle={draft?.id === null ? draft.title : undefined}
          draftPolicy={draft?.id === null ? draft.disclosurePolicy : undefined}
          onSelect={chooseEpistemic}
          onAdd={addEpistemic}
          busy={saving}
        />

        {draft && (
          <div
            ref={detail}
            className="native-item-detail studio-detail-sheet"
            data-testid="epistemic-detail-form"
          >
            {conflict && (
              <GraphConflictBanner
                entries={conflict.conflictingFields.map((field) => ({
                  field,
                  label: EPISTEMIC_FIELD_LABELS[field] ?? field,
                  localDisplay: formatEpistemicFieldValue(
                    field,
                    conflict.localCandidate[field],
                    entityNameById
                  ),
                  serverDisplay: formatEpistemicFieldValue(
                    field,
                    conflict.latest[field],
                    entityNameById
                  ),
                  selected: conflict.choices[field] ?? 'local',
                }))}
                busy={saving}
                onChooseField={handleChooseConflictField}
                onSaveMerged={() => void saveEpistemic()}
                onAdoptServerAll={handleAdoptServerAll}
                onDismissKeepEditing={() => setConflict(null)}
              />
            )}
            {deletedElsewhere && (
              <NoticeBanner
                tone="error"
                actions={
                  !dirtyHolders.size && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setSelectedId('__new__');
                        setBaseEpistemic(null);
                        setConflict(null);
                        patchDraft((current) => ({ ...current, id: null }));
                      }}
                    >
                      {'새 비밀로 작성'}
                    </button>
                  )
                }
              >
                {dirtyHolders.size
                  ? '다른 곳에서 이 비밀을 삭제했어요. 아래에서 인물별 인식 내용을 복사한 뒤 초안을 닫아 주세요.'
                  : '다른 곳에서 이 비밀을 삭제했어요. 입력한 내용을 복사하거나 새 비밀로 작성할 수 있어요.'}
              </NoticeBanner>
            )}
            {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
            <TransientNotice content={notice} />

            <fieldset className="native-form-fieldset" disabled={saving}>
              <div className="entity-detail-header studio-detail-bar">
                <div className="entity-detail-header-inputs">
                  <input
                    type="text"
                    aria-label="비밀 제목"
                    maxLength={200}
                    placeholder="예: 서하의 진짜 정체"
                    value={draft.title}
                    onChange={(event) => {
                      const nextTitle = event.target.value;
                      patchDraft((current) => ({
                        ...current,
                        title: nextTitle,
                        slug:
                          current.id === null && !current.slugTouched
                            ? makeUniqueSlug(
                                normalizeEntitySlug(nextTitle, current.slug || 'secret'),
                                takenSlugs
                              )
                            : current.slug,
                      }));
                    }}
                  />
                  <EntityPicker
                    entities={activeEntities}
                    imagesById={imagesById}
                    label="대상 항목"
                    value={draft.subjectEntityId}
                    emptyOption={{ value: '', label: '대상 항목 없음' }}
                    disabled={saving}
                    onChange={(subjectEntityId) =>
                      patchDraft((current) => ({ ...current, subjectEntityId }))
                    }
                  />
                </div>
                <div className="entity-detail-header-actions">
                  <SaveButton
                    type="button"
                    className="primary"
                    label={draft.id === null ? '비밀 추가' : '비밀 저장'}
                    text={draft.id === null ? '추가' : '저장'}
                    disabled={
                      saving ||
                      deletedElsewhere ||
                      !draft.title.trim() ||
                      !draft.truthMd.trim() ||
                      (draft.id !== null && !dirty)
                    }
                    aria-busy={saving}
                    onClick={() => void saveEpistemic()}
                  />
                  {currentEpistemic && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={saving}
                      onClick={() => setConfirmDelete(true)}
                    >
                      <DeleteIcon size={16} aria-hidden="true" />
                      {'삭제'}
                    </button>
                  )}
                </div>
              </div>

              <div className="native-work-policy-row">
                <span>{'서술자 공개 정책'}</span>
                <SegmentedControl
                  label="서술자 공개 정책"
                  size="compact"
                  value={draft.disclosurePolicy}
                  options={[
                    { value: 'strict', label: DISCLOSURE_POLICY_LABELS.strict },
                    { value: 'hint_only', label: DISCLOSURE_POLICY_LABELS.hint_only },
                    { value: 'dramatic_irony', label: DISCLOSURE_POLICY_LABELS.dramatic_irony },
                  ]}
                  onChange={(disclosurePolicy: DisclosurePolicy) =>
                    patchDraft((current) => ({ ...current, disclosurePolicy }))
                  }
                />
              </div>

              <label className="native-work-switch-row">
                <span>{'이야기 시작부터 모두 알고 있음'}</span>
                <Switch
                  checked={draft.defaultRevealed}
                  onChange={(event) =>
                    patchDraft((current) => ({
                      ...current,
                      defaultRevealed: event.target.checked,
                    }))
                  }
                />
              </label>

              <div className="studio-prose-block">
                <div className="studio-field-head">
                  <label htmlFor={truthId} className="studio-field-label">
                    <span>{'진실 원문'}</span>
                  </label>
                  <span className="studio-field-head-right">
                    <Badge tone="outline">{'시점과 정책에 따라 모델 전달 제한'}</Badge>
                    <span className="studio-char-count" aria-hidden="true">
                      {`${formatNumber(draft.truthMd.length)}자`}
                    </span>
                  </span>
                </div>
                <textarea
                  id={truthId}
                  className="studio-prose-area studio-prose-area-sm"
                  rows={4}
                  placeholder="실제 진실을 적어 두세요. 비공개 상태에서는 시점 인물이 알거나 공개를 허용하기 전까지 모델에 전달되지 않아요."
                  value={draft.truthMd}
                  onChange={(event) =>
                    patchDraft((current) => ({ ...current, truthMd: event.target.value }))
                  }
                />
              </div>

              <label>
                <span>{'공개 조건 (선택)'}</span>
                <textarea
                  rows={2}
                  placeholder="언제쯤 드러나면 좋을지 작가 메모로 남겨 두세요."
                  value={draft.revealConditionMd}
                  onChange={(event) =>
                    patchDraft((current) => ({ ...current, revealConditionMd: event.target.value }))
                  }
                />
                <span className="entity-helper-text">
                  {'작가 참고용 메모예요. 모델에 직접 전달되지 않아요.'}
                </span>
              </label>

              <details className="entity-disclosure studio-disclosure">
                <summary>{'세부 식별자'}</summary>
                <div className="entity-disclosure-body">
                  <label>
                    <span>{'영문 식별자'}</span>
                    <input
                      type="text"
                      maxLength={100}
                      spellCheck={false}
                      value={draft.slug}
                      onChange={(event) =>
                        patchDraft((current) => ({
                          ...current,
                          slug: event.target.value,
                          slugTouched: true,
                        }))
                      }
                    />
                  </label>
                </div>
              </details>
            </fieldset>

            {currentEpistemic || visibleHolders.length ? (
              <section className="studio-holders-section" aria-label="인물별 인식과 표면 정보">
                <div className="entity-holders-head">
                  <div className="studio-holders-title">
                    <strong>{'인물별 인식과 표면 정보'}</strong>
                    <span className="studio-tabular-count">
                      {`${formatNumber(visibleHolders.length)}명`}
                    </span>
                  </div>
                  {availableHolders.length > 0 && (
                    <div className="entity-holders-add">
                      <EntityPicker
                        entities={availableHolders}
                        imagesById={imagesById}
                        label="인식 추가할 인물"
                        placeholder="인물 선택…"
                        value={addHolderId}
                        disabled={holderBusy}
                        onChange={setAddHolderId}
                      />
                      <button
                        type="button"
                        className="secondary"
                        data-testid="epistemic-holder-add-button"
                        disabled={!addHolderId || holderBusy}
                        onClick={() => void addHolder(addHolderId)}
                      >
                        <AddIcon size={16} aria-hidden="true" />
                        {'인물 추가'}
                      </button>
                    </div>
                  )}
                </div>

                {visibleHolders.length === 0 ? (
                  <p className="entity-helper-text">
                    {
                      '각 인물이 이 비밀을 어떻게 인식하고 겉으로 어떻게 행동하는지 추가해 두면, 진실이 감춰진 장면에서도 자연스러운 표면 연기가 유지돼요.'
                    }
                  </p>
                ) : (
                  <div className="studio-holders-list">
                    {visibleHolders.map((holder) => {
                      const holderKey = `${holder.epistemicId}:${holder.holderEntityId}`;
                      return (
                        <HolderCard
                          key={holderKey}
                          ref={(handle) => {
                            if (handle) holderRefs.current.set(holder.holderEntityId, handle);
                            else holderRefs.current.delete(holder.holderEntityId);
                          }}
                          entity={entityById.get(holder.holderEntityId)}
                          entityName={
                            entityNameById.get(holder.holderEntityId) ?? holder.holderEntityId
                          }
                          imagesById={imagesById}
                          holder={holder}
                          disclosurePolicy={draft.disclosurePolicy}
                          defaultExpanded={newlyAddedHolderKey === holderKey}
                          busy={holderBusy}
                          missing={!presentHolderIds.has(holder.holderEntityId)}
                          onSave={saveHolder}
                          onDelete={deleteHolder}
                          onDirtyChange={handleHolderDirtyChange}
                        />
                      );
                    })}
                  </div>
                )}
              </section>
            ) : (
              <p className="entity-helper-text">
                {'비밀을 먼저 저장하면 인물별 인식과 표면 정보를 설정할 수 있어요.'}
              </p>
            )}

            <ConfirmDialog
              open={confirmDelete}
              title="비밀 삭제"
              body={`${currentEpistemic?.title ?? ''} 비밀과 인물별 인식 정보를 삭제할까요?`}
              action="삭제"
              busy={saving}
              onCancel={() => setConfirmDelete(false)}
              onConfirm={() => void deleteCurrentEpistemic()}
            />
            <ConfirmDialog
              open={pendingSwitch !== null}
              title="저장하지 않은 비밀 변경이 있어요"
              body="다른 비밀로 이동하면 지금 입력 중인 내용이 저장되지 않고 사라져요."
              action="저장하지 않고 이동"
              onCancel={() => setPendingSwitch(null)}
              onConfirm={() => {
                const target = pendingSwitch;
                setPendingSwitch(null);
                if (target?.kind === 'epistemic') applySelectEpistemic(target.ep);
                else if (target?.kind === 'new') applyStartNew();
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
