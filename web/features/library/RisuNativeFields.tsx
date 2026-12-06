import { IllustrationAppearanceEditor } from '../illustration/IllustrationAppearanceEditor.js';
import {
  readIllustrationAppearanceProfiles,
  withIllustrationAppearanceProfiles,
} from '../../../core/illustration-profiles.js';
import { UiError } from '../../lib/ui-error.js';
import { formatNumber } from '../../lib/format.js';

import { TranslationGuideEditor } from '../story/TranslationGuideEditor.js';
import {
  readNativeTranslationGuide,
  withNativeTranslationGuide,
} from '../../../core/translation-guide.js';
import { editNativeSource, resourceWithNativeSource } from '../reader/native-source-edit.js';
import { toUiMessage } from '../../lib/api-errors.js';
import type { ResourceModel } from '../../../core/resource-editing.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  useAnchorArrival,
  type ResourceAnchor,
  type ResourceAnchorRequest,
} from './resource-anchor.js';
import type { RisuContent } from '../../../core/risu-content.js';
import { detectRisuImageHandoff } from '../../../core/risu-image-handoff.js';
import {
  nativeRisuBackground,
  nativeRisuModuleBackground,
  nativeRisuExtension,
  nativeRisuLore,
  nativeRisuRegex,
  nativeRisuSources,
  nativeRisuTriggers,
  normalizeRisuContentSource,
  type RisuContentSource,
} from '../../../core/risu-native.js';
import {
  useBufferedEditorState,
  useUnappliedEditorField,
  useEditorSavePreparation,
} from './resource-editor.js';
import { PackagePortraitEditor } from './PackagePortraitEditor.js';
import { PackageFeaturesEditor } from './PackageFeaturesEditor.js';
import { RisuImageHandoffFields } from './RisuImageHandoffFields.js';
import { NativeCollectionEditor } from './NativeCollectionEditor.js';
import { NativeRisuLoreEditor } from './NativeRisuLoreEditor.js';
import { NativeRisuAssetsEditor } from './NativeRisuAssetsEditor.js';
import { NativeRisuRegexEditor } from './NativeRisuRegexEditor.js';
import { StudioPanel } from './EditorStudio.js';
import { NativeRisuTriggerEditor } from './NativeRisuTriggerEditor.js';
import { IconButton } from '../../ui/IconButton.js';
import { CbsNamesContext, CodeField } from '../../ui/CodeField.js';
import { CbsReferenceList, cbsUseLocator } from './CbsReferenceList.js';
import { useCbsNames, useContentReferences } from './cbs-reference-index.js';
import {
  codeFieldName,
  revealEditorTarget,
  type EditorJumpTarget,
  type EditorReveal,
} from '../../ui/code-field-reveal.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { CodeIcon, DisplayIcon } from '../../ui/ui-icons.js';
import {
  FirstMessageWorkspace,
  RisuDraftStartPreview,
  useDraftPreviewShown,
} from './RisuDraftStartPreview.js';
import { useCompactLayout } from '../../ui/useCompactLayout.js';
import {
  readPresentationChoice,
  writePresentationSetting,
} from '../../lib/presentation-settings.js';
import { markupPreview } from '../reader/markup-preview.js';
import {
  availableSections,
  contentSection,
  contentSectionLabelKey,
  contentSectionRegistry,
  isAuthoringPath,
  isStandaloneModule,
  type ContentSection,
} from './studio-sections.js';
import { storageKeys } from '../../lib/storage-keys.js';
import './native-editor.css';

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const string = (value: unknown) => (typeof value === 'string' ? value : '');
const GREETING_FONT_KEY = storageKeys.firstMessageFont;
const GREETING_FONTS = ['body', 'mono'] as const;
type SourcePart = 'greetings' | 'lore' | 'regex' | 'triggers' | 'card' | 'module';
type Section = ContentSection;
type Jump = { section: Section; index: number; epoch: number };
const itemSections: readonly Section[] = ['greetings', 'lore', 'regex', 'triggers'];
const cbsIndexSections: ReadonlySet<Section> = new Set([
  'greetings',
  'lore',
  'instructions',
  'display',
  'variables',
  'triggers',
  'regex',
  'source',
]);
let jumpEpoch = 0;

function anchorSection(anchor: ResourceAnchor): Section {
  if (anchor.section === 'lore') return 'lore';
  return contentSection(anchor.path ?? '') ?? 'basic';
}

export function RisuNativeFields({
  kind = 'bot',
  value,
  onChange,
  onDraftChange,
  onPortraitBusy,
  anchor = null,
  section,
  onSelect,
  idPrefix: id,
  overview,
  saved = null,
  reveal = null,
}: {
  kind?: 'bot' | 'persona' | 'module';
  saved?: { id: string; revision: number } | null;
  reveal?: EditorReveal | null;
  value: RisuContent;
  onChange: (value: RisuContent) => void;
  onDraftChange?: (dirty: boolean) => void;
  onPortraitBusy: (busy: boolean) => void;
  anchor?: ResourceAnchorRequest | null;
  section: Section;
  onSelect: (section: Section) => void;
  idPrefix: string;
  overview?: ReactNode;
}) {
  const native = value.nativeRisu;
  const standalone = isStandaloneModule(value);
  const available = availableSections(contentSectionRegistry, value);
  const [greetingFont, setGreetingFont] = useState(() =>
    readPresentationChoice(GREETING_FONT_KEY, GREETING_FONTS, 'body')
  );
  const requested = anchor?.anchor ?? null;
  const anchoredLore =
    requested && anchorSection(requested) === 'lore' && requested.index !== null
      ? { index: requested.index, epoch: requested.epoch }
      : null;
  const [jump, setJump] = useState<Jump | null>(null);
  const [previewShown, togglePreview] = useDraftPreviewShown();
  const compact = useCompactLayout();
  const arrival = useRef<AbortController | null>(null);
  const defaultsField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => () => arrival.current?.abort(), []);
  const anchoredEpoch = anchoredLore?.epoch;
  useEffect(() => {
    if (anchoredEpoch !== undefined) setJump(null);
  }, [anchoredEpoch]);
  const focusFor = (target: Section) =>
    jump?.section === target ? { index: jump.index, epoch: jump.epoch } : null;
  const loreFocus = focusFor('lore') ?? anchoredLore;
  const [cbsIndexEnabled, setCbsIndexEnabled] = useState(() => cbsIndexSections.has(section));
  if (cbsIndexSections.has(section) && !cbsIndexEnabled) setCbsIndexEnabled(true);
  const references = useContentReferences(native, cbsIndexEnabled);
  const names = useCbsNames(references);
  const locate = cbsUseLocator((target) =>
    available.includes(target as Section) ? contentSectionLabelKey(target as Section) : target
  );
  function jumpTo(use: EditorJumpTarget) {
    const target = use.section as Section;
    if (!available.includes(target)) return;
    onSelect(target);
    if (use.item !== null && itemSections.includes(target))
      setJump({ section: target, index: use.item, epoch: --jumpEpoch });
    arrival.current?.abort();
    arrival.current = new AbortController();
    revealEditorTarget(
      () => document.getElementById(`${id}-${target}-panel`),
      use,
      '.native-item-detail, .nl-detail, .native-trigger-editor',
      arrival.current.signal
    );
  }
  const revealed = useRef(0);
  const revealTarget = useStableHandler(jumpTo);
  useEffect(() => {
    if (!reveal || revealed.current === reveal.epoch) return;
    revealed.current = reveal.epoch;
    revealTarget(reveal);
  }, [reveal, revealTarget]);
  function addDefault(name: string) {
    const current = string(
      standalone ? native.module?.defaultVariables : nativeRisuExtension(native).defaultVariables
    );
    const separator = current && !current.endsWith('\n') ? '\n' : '';
    const next = `${current}${separator}${name}=`;
    if (standalone) field('defaultVariables', next);
    else extension('defaultVariables', next);
    requestAnimationFrame(() => {
      const element = defaultsField.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(next.length, next.length);
    });
  }
  const anchoredSection = (target: ResourceAnchor) => {
    const wanted = anchorSection(target);
    return available.includes(wanted) ? wanted : 'basic';
  };
  const anchoredAuthoring = (target: ResourceAnchor) =>
    target.section !== 'lore' && isAuthoringPath(target.path ?? '');
  useAnchorArrival(
    anchor,
    (target) => {
      const section = anchoredSection(target);
      const panel = document.getElementById(`${id}-${section}-panel`);
      if (section === 'basic' && anchoredAuthoring(target))
        return panel?.querySelector('.native-authoring') ?? null;
      return section === 'lore' && target.index !== null
        ? (panel?.querySelector('.nl-detail') ?? null)
        : panel;
    },
    (target) => {
      onSelect(anchoredSection(target));
    }
  );
  const [part, setPart] = useState<SourcePart>('lore');
  const [draft, setDraft] = useBufferedEditorState<{
    part: SourcePart;
    text: string;
  } | null>('package.native.source', null);
  const [error, setError] = useState<string | null>(null);
  const [modulesDirty, setModulesDirty] = useState(false);
  const [regexDirty, setRegexDirty] = useState(false);
  const [triggersDirty, setTriggersDirty] = useState(false);
  const [portraitBusy, setPortraitBusy] = useState(false);
  const [assetsBusy, setAssetsBusy] = useState(false);
  useEffect(() => {
    onPortraitBusy(portraitBusy || assetsBusy);
  }, [portraitBusy, assetsBusy, onPortraitBusy]);
  useEffect(() => () => onPortraitBusy(false), [onPortraitBusy]);
  useUnappliedEditorField('package.native.source', !!draft);
  useEffect(() => {
    onDraftChange?.(!!draft || modulesDirty || regexDirty || triggersDirty);
  }, [draft, modulesDirty, regexDirty, triggersDirty, onDraftChange]);
  useEffect(() => () => onDraftChange?.(false), [onDraftChange]);
  const update = (input: RisuContentSource) => {
    onChange({
      ...value,
      title: string(standalone ? input.module?.name : input.card.name),
      nativeRisu: input,
      imageHandoff: detectRisuImageHandoff(input, value.imageHandoff),
    });
  };
  const field = (key: string, next: string) =>
    update({
      ...native,
      ...(standalone
        ? { module: { ...native.module, [key]: next } }
        : { card: { ...native.card, [key]: next } }),
    });
  const extension = (key: string, next: string) =>
    update({
      ...native,
      card: {
        ...native.card,
        extensions: {
          ...object(native.card.extensions),
          risuai: { ...nativeRisuExtension(native), [key]: next },
        },
      },
    });
  const writeBotToggles = (next: string) => {
    const nextModule =
      native.module && Object.hasOwn(native.module, 'customModuleToggle')
        ? Object.fromEntries(
            Object.entries(native.module).filter(([key]) => key !== 'customModuleToggle')
          )
        : native.module;
    update({
      ...native,
      ...(nextModule !== undefined ? { module: nextModule } : {}),
      card: {
        ...native.card,
        extensions: {
          ...object(native.card.extensions),
          risuai: { ...nativeRisuExtension(native), toggles: next },
        },
      },
    });
  };
  const lore = nativeRisuLore(native);
  const regex =
    (native.module ? native.module.regex : nativeRisuExtension(native).customScripts) ?? [];
  const writeRegex = (entries: unknown[]) =>
    update({
      ...native,
      ...(native.module
        ? { module: { ...native.module, regex: entries } }
        : {
            card: {
              ...native.card,
              extensions: {
                ...object(native.card.extensions),
                risuai: { ...nativeRisuExtension(native), customScripts: entries },
              },
            },
          }),
    });
  const moduleLore = native.module?.lorebook != null || standalone;
  const triggers = native.module
    ? native.module.trigger
    : nativeRisuExtension(native).triggerscript;
  const writeTriggers = (entries: unknown[]) =>
    update({
      ...native,
      ...(native.module
        ? { module: { ...native.module, trigger: entries } }
        : {
            card: {
              ...native.card,
              extensions: {
                ...object(native.card.extensions),
                risuai: { ...nativeRisuExtension(native), triggerscript: entries },
              },
            },
          }),
    });
  const writeLore = (entries: Record<string, unknown>[]) =>
    update({
      ...native,
      ...(moduleLore
        ? { module: { ...native.module, lorebook: entries } }
        : {
            card: {
              ...native.card,
              character_book: { ...object(native.card.character_book), entries },
            },
          }),
    });
  const greetings = [
    string(native.card.first_mes),
    ...(Array.isArray(native.card.alternate_greetings)
      ? native.card.alternate_greetings.map(string)
      : []),
  ];
  const writeGreetings = (entries: string[]) =>
    update({
      ...native,
      card: { ...native.card, first_mes: entries[0] ?? '', alternate_greetings: entries.slice(1) },
    });
  const selectedPart = draft?.part ?? part;
  const source = {
    greetings: native.card.alternate_greetings ?? [],
    lore,
    regex: native.module
      ? (native.module.regex ?? [])
      : (nativeRisuExtension(native).customScripts ?? []),
    triggers: native.module
      ? (native.module.trigger ?? [])
      : (nativeRisuExtension(native).triggerscript ?? []),
    card: native.card,
    module: native.module ?? {},
  }[selectedPart];
  useEditorSavePreparation('package.native.source', (model) => {
    if (!draft) return model;
    if (!('package' in model)) throw new UiError('콘텐츠 원문을 확인해 주세요.');
    return resourceWithNativeSource(
      model,
      editNativeSource(model.package.nativeRisu!, draft.part, draft.text)
    );
  });
  const prepareEntries = (model: ResourceModel, part: 'regex' | 'triggers', entries: unknown[]) => {
    if (!('package' in model)) throw new UiError('콘텐츠 원문을 확인해 주세요.');
    return resourceWithNativeSource(
      model,
      editNativeSource(model.package.nativeRisu!, part, JSON.stringify(entries))
    );
  };
  function applyJson() {
    if (!draft) return;
    try {
      update(normalizeRisuContentSource(editNativeSource(native, draft.part, draft.text)));
      setDraft(null);
      setError(null);
    } catch (caught) {
      setError(toUiMessage(caught));
    }
  }
  const description = string(standalone ? native.module?.description : native.card.description);
  const creator = string(native.card.creator);
  const version = string(native.card.character_version);
  const rawEditor = section === 'source' && (
    <div className="native-source-editor">
      <p className="muted">
        {`로어 ${formatNumber(Number(lore.length))}개, 정규식 ${formatNumber(Number(nativeRisuRegex(native).length))}개, 트리거 ${formatNumber(Number(nativeRisuTriggers(native).length))}개`}
      </p>
      <label>
        {'편집 대상'}
        <select
          aria-label={'Risu 원문 편집 대상'}
          value={selectedPart}
          disabled={!!draft}
          onChange={(e) => setPart(e.target.value as SourcePart)}
        >
          {!standalone && <option value="greetings">{'대체 첫 메시지'}</option>}
          <option value="lore">{'로어'}</option>
          <option value="regex">{'정규식'}</option>
          <option value="triggers">{'트리거 / Lua'}</option>
          {!standalone && <option value="card">{'카드 전체 JSON'}</option>}
          {native.module && <option value="module">{'모듈 전체 JSON'}</option>}
        </select>
      </label>
      <label>
        {'원문 JSON'}
        <textarea
          className="native-main-text"
          aria-label={'Risu 원문 JSON'}
          rows={18}
          spellCheck={false}
          value={draft?.text ?? JSON.stringify(source, null, 2)}
          onChange={(e) => setDraft({ part: selectedPart, text: e.target.value })}
        />
      </label>
      <div className="form-actions">
        <button type="button" disabled={!draft} onClick={applyJson}>
          {'편집기에 적용'}
        </button>
        <button
          type="button"
          className="ghost"
          disabled={!draft}
          onClick={() => {
            setDraft(null);
            setError(null);
          }}
        >
          {'입력 되돌리기'}
        </button>
      </div>
    </div>
  );
  return (
    <CbsNamesContext.Provider value={names}>
      <div className="native-editor native-content-editor full">
        {draft && (
          <p className="native-editor-notice" role="status">
            {'적용하지 않은 원문이 있어요.'}{' '}
            <button type="button" className="ghost" onClick={() => onSelect('source')}>
              {'원문 확인'}
            </button>
          </p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <fieldset disabled={!!draft} className="native-panel-fields">
          <StudioPanel section="translation" className="native-section-body">
            <TranslationGuideEditor
              value={readNativeTranslationGuide(native)}
              generateContext={{
                kind,
                title: value.title,
                description:
                  typeof (standalone ? native.module?.description : native.card.description) ===
                  'string'
                    ? String(standalone ? native.module?.description : native.card.description)
                    : '',
                personality:
                  !standalone && typeof native.card.personality === 'string'
                    ? native.card.personality
                    : '',
                scenario:
                  !standalone && typeof native.card.scenario === 'string'
                    ? native.card.scenario
                    : '',
                firstMessage:
                  !standalone && typeof native.card.first_mes === 'string'
                    ? native.card.first_mes
                    : '',
                loreExcerpt: (() => {
                  const parts: string[] = [];
                  let total = 0;
                  for (const entry of nativeRisuLore(native)) {
                    if (entry.mode === 'folder') continue;
                    const label =
                      (typeof entry.comment === 'string' && entry.comment.trim()) ||
                      (typeof entry.name === 'string' && entry.name.trim()) ||
                      '';
                    const body =
                      typeof entry.content === 'string' ? entry.content.trim().slice(0, 400) : '';
                    if (!label && !body) continue;
                    const line = label && body ? `${label}: ${body}` : label || body;
                    if (total + line.length > 8_000) break;
                    parts.push(line);
                    total += line.length + 1;
                  }
                  return parts.join('\n');
                })(),
              }}
              onChange={(guide) => update(withNativeTranslationGuide(native, guide))}
            />
          </StudioPanel>
          <StudioPanel section="appearances" className="native-section-body">
            <IllustrationAppearanceEditor
              key={value.id}
              images={value.images ?? []}
              value={readIllustrationAppearanceProfiles(standalone ? native.module! : native.card)}
              onChange={(profiles) =>
                update({
                  ...native,
                  ...(standalone
                    ? { module: withIllustrationAppearanceProfiles(native.module!, profiles) }
                    : { card: withIllustrationAppearanceProfiles(native.card, profiles) }),
                })
              }
            />
          </StudioPanel>
          <StudioPanel section="basic" className="native-section-body native-basic-body">
            <div className="native-overview">
              <div className="native-overview-main native-description-field">
                <label>
                  {standalone ? '모듈 설명' : '카드 설명'}
                  <CodeField
                    className="native-description"
                    name={codeFieldName('basic', null, 'description')}
                    aria-label={standalone ? '모듈 설명' : '카드 설명'}
                    aria-describedby={`${id}-description-count`}
                    value={description}
                    onChange={(next) => field('description', next)}
                  />
                </label>
                <small id={`${id}-description-count`} className="native-field-count">
                  {`${formatNumber(Number(description.length))}자`}
                </small>
              </div>
              <div className="native-overview-meta">
                <PackagePortraitEditor
                  value={value}
                  onChange={onChange}
                  onDirtyChange={setPortraitBusy}
                >
                  {overview}
                </PackagePortraitEditor>
                {!standalone && (
                  <section className="native-authoring" aria-labelledby={`${id}-authoring-heading`}>
                    <h3 id={`${id}-authoring-heading`}>{'제작 정보'}</h3>
                    <label>
                      {'제작자 코멘트'}
                      <textarea
                        aria-label={'제작자 코멘트'}
                        rows={4}
                        value={string(native.card.creator_notes)}
                        onChange={(e) => field('creator_notes', e.target.value)}
                      />
                    </label>
                    <label>
                      {'제작자'}
                      <input value={creator} onChange={(e) => field('creator', e.target.value)} />
                    </label>
                    <label>
                      {'자료 버전'}
                      <input
                        value={version}
                        onChange={(e) => field('character_version', e.target.value)}
                      />
                    </label>
                  </section>
                )}
              </div>
            </div>
          </StudioPanel>
          {!standalone && (
            <StudioPanel section="greetings" className="native-panes">
              <NativeCollectionEditor
                focus={focusFor('greetings')}
                label={'첫 메시지'}
                items={greetings.map((message, i) => ({
                  title: i === 0 ? '기본 첫 메시지' : `대체 첫 메시지 ${formatNumber(Number(i))}`,
                  subtitle: message
                    ? markupPreview(message, 55) || '코드만 있는 메시지'
                    : undefined,
                }))}
                onAdd={() => writeGreetings([...greetings, ''])}
                onMove={(i, delta) => {
                  const next = [...greetings];
                  [next[i], next[i + delta]] = [next[i + delta], next[i]];
                  writeGreetings(next);
                }}
                onReorder={(from, to) => {
                  const next = [...greetings];
                  const [moved] = next.splice(from, 1);
                  next.splice(to, 0, moved);
                  writeGreetings(next);
                }}
                onRemove={(i) =>
                  writeGreetings(
                    greetings.length === 1 ? [''] : greetings.filter((_, n) => n !== i)
                  )
                }
                isEmpty={(i) => !greetings[i]?.trim()}
                actions={
                  <>
                    {saved && !compact && (
                      <IconButton
                        label={'미리보기 표시'}
                        icon={DisplayIcon}
                        aria-pressed={previewShown}
                        onClick={togglePreview}
                      />
                    )}
                    <IconButton
                      label={'고정폭 글꼴'}
                      icon={CodeIcon}
                      aria-pressed={greetingFont === 'mono'}
                      onClick={() => {
                        const next = greetingFont === 'mono' ? 'body' : 'mono';
                        setGreetingFont(next);
                        writePresentationSetting(GREETING_FONT_KEY, next);
                      }}
                    />
                  </>
                }
              >
                {(i) => {
                  const editor = (
                    <CodeField
                      className="native-main-text"
                      name={codeFieldName(
                        'greetings',
                        i,
                        i === 0 ? 'first_mes' : 'alternate_greetings'
                      )}
                      font={greetingFont}
                      aria-label={i === 0 ? '기본 첫 메시지' : '대체 첫 메시지'}
                      value={greetings[i] ?? ''}
                      onChange={(next) =>
                        writeGreetings(greetings.map((message, n) => (n === i ? next : message)))
                      }
                    />
                  );
                  if (!saved || section !== 'greetings') return editor;
                  return (
                    <FirstMessageWorkspace
                      shown={previewShown}
                      field={editor}
                      preview={
                        <RisuDraftStartPreview
                          contentId={saved.id}
                          revision={saved.revision}
                          native={native}
                          text={greetings[i] ?? ''}
                          surfaceKey={`${saved.id}:greeting:${i}`}
                        />
                      }
                    />
                  );
                }}
              </NativeCollectionEditor>
            </StudioPanel>
          )}
          <StudioPanel section="lore" className="native-panes">
            <NativeRisuLoreEditor
              focus={loreFocus}
              entries={lore}
              moduleLore={moduleLore}
              onChange={writeLore}
              selectionControl={
                <label>
                  {'로어 선택 방식'}
                  <select
                    value={value.loreActivation?.mode ?? 'model'}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        loreActivation: {
                          ...value.loreActivation,
                          mode: e.target.value as 'model' | 'discoverable' | 'risu-keyword',
                        },
                      })
                    }
                  >
                    <option value="model">{'관련성 판단'}</option>
                    <option value="risu-keyword">
                      {'Risu 키워드와 데코레이터 자동 활성 (0토큰)'}
                    </option>
                    <option value="discoverable">{'필요할 때 모델이 읽기'}</option>
                  </select>
                </label>
              }
            />
          </StudioPanel>
          <StudioPanel section="assets" className="native-section-body">
            <NativeRisuAssetsEditor
              value={value}
              onChange={onChange}
              onBusyChange={setAssetsBusy}
            />
          </StudioPanel>
          {!standalone && (
            <StudioPanel section="instructions" className="native-section-body">
              <div className="native-form-stack">
                <label>
                  {'글로벌 노트'}
                  <CodeField
                    name={codeFieldName('instructions', null, 'post_history_instructions')}
                    aria-label={'글로벌 노트'}
                    rows={8}
                    value={string(native.card.post_history_instructions)}
                    onChange={(next) => field('post_history_instructions', next)}
                  />
                </label>
                <label>
                  {'대화 예시'}
                  <CodeField
                    name={codeFieldName('instructions', null, 'mes_example')}
                    aria-label={'대화 예시'}
                    rows={8}
                    value={string(native.card.mes_example)}
                    onChange={(next) => field('mes_example', next)}
                  />
                </label>
              </div>
            </StudioPanel>
          )}
          <StudioPanel section="variables" className="native-section-body">
            <div className="native-form-stack">
              <label>
                {'기본 변수'}
                <textarea
                  ref={defaultsField}
                  rows={8}
                  value={string(
                    standalone
                      ? native.module?.defaultVariables
                      : nativeRisuExtension(native).defaultVariables
                  )}
                  onChange={(e) =>
                    standalone
                      ? field('defaultVariables', e.target.value)
                      : extension('defaultVariables', e.target.value)
                  }
                />
              </label>
              <label>
                {'토글 정의'}
                <textarea
                  rows={8}
                  value={nativeRisuSources(native).toggles.text}
                  onChange={(e) =>
                    standalone
                      ? field('customModuleToggle', e.target.value)
                      : writeBotToggles(e.target.value)
                  }
                />
              </label>
              <CbsReferenceList
                index={references}
                locate={locate}
                onJump={jumpTo}
                onAddDefault={addDefault}
              />
            </div>
          </StudioPanel>
          <StudioPanel section="display" className="native-section-body">
            <div className="native-form-stack">
              <label>
                {'배경 HTML / CSS'}
                <CodeField
                  language="html"
                  className="native-main-text"
                  name={codeFieldName(
                    'display',
                    null,
                    standalone ? 'backgroundEmbedding' : 'backgroundHTML'
                  )}
                  aria-label={'배경 HTML / CSS'}
                  spellCheck={false}
                  font="mono"
                  value={
                    standalone ? nativeRisuModuleBackground(native) : nativeRisuBackground(native)
                  }
                  onChange={(next) =>
                    standalone
                      ? field('backgroundEmbedding', next)
                      : extension('backgroundHTML', next)
                  }
                />
              </label>
              {value.imageHandoff && (
                <RisuImageHandoffFields
                  policy={value.imageHandoff}
                  selected={value.imageHandoff.ranges
                    .filter((range) => range.enabled)
                    .map((range) => range.id)}
                  onChange={(ids) =>
                    onChange({
                      ...value,
                      imageHandoff: {
                        ...value.imageHandoff!,
                        ranges: value.imageHandoff!.ranges.map((range) => ({
                          ...range,
                          enabled: ids.includes(range.id),
                        })),
                      },
                    })
                  }
                />
              )}
            </div>
          </StudioPanel>
          <StudioPanel section="modules" className="native-section-body">
            <PackageFeaturesEditor
              value={value}
              onChange={onChange}
              onDirtyChange={setModulesDirty}
            />
          </StudioPanel>
        </fieldset>
        <StudioPanel section="triggers" className="native-section-body">
          <NativeRisuTriggerEditor
            focus={focusFor('triggers')}
            value={Array.isArray(triggers) ? triggers : []}
            draftPath="package.native.triggers"
            onChange={writeTriggers}
            prepareSave={(model, entries) => prepareEntries(model, 'triggers', entries)}
            onPendingChange={setTriggersDirty}
            disabled={!!draft}
          />
        </StudioPanel>
        <StudioPanel section="regex" className="native-panes native-regex-panel">
          <NativeRisuRegexEditor
            focus={focusFor('regex')}
            value={Array.isArray(regex) ? regex : []}
            draftPath="package.native.regex"
            onChange={writeRegex}
            prepareSave={(model, entries) => prepareEntries(model, 'regex', entries)}
            onPendingChange={setRegexDirty}
            disabled={!!draft}
          />
        </StudioPanel>
        <StudioPanel section="source" className="native-section-body">
          <fieldset className="native-panel-fields" disabled={regexDirty || triggersDirty}>
            {rawEditor}
          </fieldset>
        </StudioPanel>
      </div>
    </CbsNamesContext.Provider>
  );
}
