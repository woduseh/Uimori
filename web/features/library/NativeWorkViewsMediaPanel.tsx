import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CUSTOM_VIEW_DOCK_CHROME_MODES,
  CUSTOM_VIEW_DOCK_CORNER_POSITIONS,
  CUSTOM_VIEW_DOCK_POSITIONS,
  CUSTOM_VIEW_DOCK_PRESENTATIONS,
  CUSTOM_VIEW_PLACEMENTS,
  CUSTOM_VIEW_PROP_TYPES,
  scanCustomViewTags,
  type CustomViewDockChromeMode,
  type CustomViewDockCornerPosition,
  type CustomViewDockPosition,
  type CustomViewDockPresentation,
  type CustomViewPlacement,
  type CustomViewPropType,
  type NativeCustomViewDefinition,
  type NativeCustomViewProp,
  type ParsedCustomViewOccurrence,
} from '../../../core/custom-views.js';
import type {
  NativeWork,
  NativeWorkAudioTrack,
  NativeWorkFont,
} from '../../../core/native-work.js';
import {
  buildWorkFontFaceCss,
  MAX_WORK_AUDIO_TRACKS,
  MAX_WORK_FONTS,
} from '../../../core/package-media.js';
import { inferScriptLanguage } from '../../../core/work-script-types.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Switch } from '../../ui/BooleanControls.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { AddIcon, DeleteIcon } from '../../ui/ui-icons.js';
import { CustomViewSurface, type CustomViewScriptRuntimeEnv } from '../reader/CustomViewSurface.js';
import {
  DraftCommitInput,
  NativeWorkAudioSubpanel,
  NativeWorkCssSubpanel,
  NativeWorkFontsSubpanel,
} from './NativeWorkMediaSubpanels.js';
import { NativeWorkScriptsSubpanel } from './NativeWorkScriptsSubpanel.js';
import { uploadPackageAudioFile, uploadPackageFontFile } from './package-media-upload.js';

type SubTab = 'views' | 'scripts' | 'css' | 'fonts' | 'audio';

const PLACEMENT_LABELS: Record<CustomViewPlacement, string> = {
  block: '블록 카드',
  inline: '문장 인라인',
  pin: '강조 고정 카드',
  overlay: '모달 오버레이',
  dock: '상시 크롬 독',
};

const DOCK_PRESENTATION_LABELS: Record<CustomViewDockPresentation, string> = {
  drawer: '사이드 드로어',
  popover: '플로팅 팝오버',
  modal: '중앙 모달',
};

const DOCK_POSITION_LABELS: Record<CustomViewDockPosition, string> = {
  auto: '자동 (데스크톱 위, 모바일 아래)',
  'bottom-right': '오른쪽 아래',
  'bottom-left': '왼쪽 아래',
  'top-right': '오른쪽 위',
  'top-left': '왼쪽 위',
};

const DOCK_MOBILE_POSITION_LABELS: Record<CustomViewDockCornerPosition, string> = {
  'bottom-right': '오른쪽 아래',
  'bottom-left': '왼쪽 아래',
  'top-right': '오른쪽 위',
  'top-left': '왼쪽 위',
};

const DOCK_CHROME_LABELS: Record<CustomViewDockChromeMode, string> = {
  default: '기본 헤더',
  frameless: '프레임 없음 (자체 헤더)',
};

const STARTER_STATUS_VIEW: NativeCustomViewDefinition = {
  tag: 'status-card',
  title: '상태창 카드',
  description: '인물과 장면 상태 및 0토큰 스크립트 액션 버튼을 깔끔하게 표시하는 카드',
  placement: 'block',
  props: [
    { name: 'title', type: 'string', default: '현재 상태', translatable: true },
    { name: 'location', type: 'string', default: '만월 저택', translatable: true },
    { name: 'hp', type: 'number', default: '100' },
  ],
  slots: [{ name: 'default', translatable: true, markdown: false }],
  css: `.card {
  border: 1px solid var(--_cv-border);
  border-radius: 12px;
  padding: 0.85rem 1rem;
  background: var(--_cv-surface);
  display: grid;
  gap: 0.55rem;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
}
.loc {
  font-size: 0.8rem;
  color: var(--_cv-muted);
}
.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 0.8rem;
  font-size: 0.85rem;
}
.body {
  font-size: 0.9rem;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}
.actions button {
  padding: 0.3rem 0.65rem;
  border-radius: 8px;
  border: 1px solid var(--_cv-border);
  background: var(--_cv-paper);
  font-size: 0.8rem;
}`,
  includeInPrompt: true,
};

const STARTER_STATUS_SCRIPT = `export function renderView(ctx) {
  if (ctx.tag !== 'status-card') return null;
  const e = ctx.escapeHtml;
  const tension = Number(ctx.state.tension ?? 1);
  const dice = ctx.state.diceResult;
  return \`<div class="card">
  <div class="head">
    <strong>\${e(ctx.props.title ?? '현재 상태')}</strong>
    <span class="loc">\${e(ctx.props.location ?? '')}</span>
  </div>
  <div class="stats">
    <span>체력: <b>\${e(ctx.props.hp ?? '100')}</b></span>
    <span>긴장도: <b>\${e(tension)}</b></span>
    \${dice ? \`<span>주사위: <b>\${e(dice.total)}</b> (\${e(dice.notation)})</span>\` : ''}
  </div>
  <div class="body">\${e(ctx.slots.default ?? '')}</div>
  <div class="actions">
    <button type="button" data-ui-script="incTension">긴장도 +1 (0토큰)</button>
    <button type="button" data-ui-script="rollCheck">1d20 판정 (0토큰)</button>
  </div>
</div>\`;
}

export function onAction(ctx) {
  if (ctx.action.name === 'incTension') {
    ctx.incState('tension', 1);
  } else if (ctx.action.name === 'rollCheck') {
    const roll = ctx.rollDice('1d20');
    ctx.setState('diceResult', roll);
  }
}
`;

function uniqueSlug(existing: ReadonlySet<string>, candidate: string): string {
  if (!existing.has(candidate)) return candidate;
  let suffix = 2;
  while (existing.has(`${candidate}-${suffix}`)) suffix++;
  return `${candidate}-${suffix}`;
}

export function NativeWorkViewsMediaPanel({
  work,
  disabled,
  onChangeWork,
}: {
  work: NativeWork;
  disabled: boolean;
  onChangeWork: (updater: (current: NativeWork) => NativeWork) => void;
}) {
  const [subTab, setSubTab] = useState<SubTab>('views');
  const [selectedViewIdx, setSelectedViewIdx] = useState(0);
  const [previewSampleByTag, setPreviewSampleByTag] = useState<Record<string, string>>({});
  const [previewState, setPreviewState] = useState<Record<string, unknown>>({ tension: 1 });
  const [uploadBusy, setUploadBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
    };
  }, []);

  const views = work.views ?? [];
  const scriptModules = work.scripts?.modules ?? [];
  const fonts = work.fonts ?? [];
  const audioTracks = work.audio?.tracks ?? [];
  const audioThemes = work.audio?.themes ?? {};
  const activeView = views[selectedViewIdx] ?? views[0];

  const fontPreviewCss = useMemo(() => buildWorkFontFaceCss(fonts), [fonts]);

  const defaultSampleForView = (view: NativeCustomViewDefinition): string => {
    const sampleAttrs = (view.props ?? [])
      .slice(0, 4)
      .map((p) => {
        const val =
          p.default !== undefined
            ? p.default
            : p.type === 'number'
              ? '100'
              : p.type === 'boolean'
                ? 'true'
                : '예시';
        return `${p.name}="${val.replace(/"/gu, '&quot;')}"`;
      })
      .join(' ');
    return `<ui:${view.tag}${sampleAttrs ? ` ${sampleAttrs}` : ''}>커스텀 뷰 미리보기 문장입니다.</ui:${view.tag}>`;
  };

  const activeSampleRaw = activeView
    ? (previewSampleByTag[activeView.tag] ?? defaultSampleForView(activeView))
    : '';

  const previewOccurrence = useMemo<ParsedCustomViewOccurrence | null>(() => {
    if (!activeView) return null;
    const scanned = scanCustomViewTags(activeSampleRaw, new Set([activeView.tag]));
    if (scanned[0]) return scanned[0];
    return {
      id: 'preview-0',
      tag: activeView.tag,
      raw: activeSampleRaw,
      start: 0,
      end: activeSampleRaw.length,
      selfClosing: false,
      standalone: true,
      attrs: {},
      slots: { default: '미리보기 슬롯 텍스트' },
    };
  }, [activeView, activeSampleRaw]);

  const updateViewAt = (
    idx: number,
    updater: (prev: NativeCustomViewDefinition) => NativeCustomViewDefinition
  ) => {
    onChangeWork((current) => {
      const list = [...(current.views ?? [])];
      if (!list[idx]) return current;
      list[idx] = updater(list[idx]!);
      return { ...current, views: list };
    });
  };

  const addCustomView = (template?: NativeCustomViewDefinition) => {
    const usedTags = new Set(views.map((v) => v.tag));
    const tag = uniqueSlug(usedTags, template?.tag ?? 'custom-card');
    const nextView: NativeCustomViewDefinition = template
      ? { ...structuredClone(template), tag }
      : {
          tag,
          title: '새 커스텀 뷰',
          placement: 'block',
          props: [{ name: 'title', type: 'string', default: '제목', translatable: true }],
          css: '.box { padding: 0.75rem 1rem; border-radius: 10px; border: 1px solid var(--_cv-border); background: var(--_cv-surface); }',
          includeInPrompt: true,
        };
    onChangeWork((current) => {
      const needsStarterScript =
        template?.tag === STARTER_STATUS_VIEW.tag && !current.scripts?.modules.length;
      return {
        ...current,
        views: [...(current.views ?? []), nextView],
        ...(needsStarterScript
          ? {
              scripts: {
                entry: 'main.js',
                modules: [
                  { id: 'main.js', language: 'js' as const, source: STARTER_STATUS_SCRIPT },
                ],
              },
            }
          : {}),
      };
    });
    setSelectedViewIdx(views.length);
  };

  const removeCustomView = (idx: number) => {
    onChangeWork((current) => {
      const next = (current.views ?? []).filter((_, i) => i !== idx);
      const updated = { ...current };
      if (next.length > 0) updated.views = next;
      else delete updated.views;
      return updated;
    });
    setSelectedViewIdx((prev) => Math.max(0, prev - 1));
  };

  async function handleFontFiles(files: FileList | null) {
    if (!files?.length || disabled || uploadBusy) return;
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setUploadBusy(true);
    setError(null);
    setNotice(null);
    try {
      const added: NativeWorkFont[] = [];
      const usedIds = new Set(fonts.map((f) => f.id));
      for (const file of Array.from(files)) {
        if (fonts.length + added.length >= MAX_WORK_FONTS) break;
        const uploaded = await uploadPackageFontFile(file, controller.signal);
        const id = uniqueSlug(usedIds, uploaded.suggestedId);
        usedIds.add(id);
        added.push({
          id,
          title: uploaded.suggestedTitle,
          family: uploaded.suggestedTitle.replace(/["\\]/gu, '') || id,
          blobHash: uploaded.hash,
          mime: uploaded.mime,
          weight: '100 900',
          style: 'normal',
          display: 'swap',
        });
      }
      if (!controller.signal.aborted && added.length > 0) {
        onChangeWork((current) => ({
          ...current,
          fonts: [...(current.fonts ?? []), ...added],
        }));
        setNotice(`웹폰트 ${added.length}개를 작품에 내장했어요.`);
      }
    } catch (caught) {
      if (!controller.signal.aborted) {
        setError(toUiMessage(caught, '웹폰트를 업로드하지 못했어요.'));
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setUploadBusy(false);
      }
    }
  }

  async function handleAudioFiles(files: FileList | null) {
    if (!files?.length || disabled || uploadBusy) return;
    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setUploadBusy(true);
    setError(null);
    setNotice(null);
    try {
      const added: NativeWorkAudioTrack[] = [];
      const usedIds = new Set(audioTracks.map((t) => t.id));
      for (const file of Array.from(files)) {
        if (audioTracks.length + added.length >= MAX_WORK_AUDIO_TRACKS) break;
        const uploaded = await uploadPackageAudioFile(file, controller.signal);
        const id = uniqueSlug(usedIds, uploaded.suggestedId);
        usedIds.add(id);
        added.push({
          id,
          title: uploaded.suggestedTitle,
          kind: 'bgm',
          blobHash: uploaded.hash,
          mime: uploaded.mime,
          loop: true,
          volume: 1,
        });
      }
      if (!controller.signal.aborted && added.length > 0) {
        onChangeWork((current) => ({
          ...current,
          audio: {
            ...current.audio,
            tracks: [...(current.audio?.tracks ?? []), ...added],
          },
        }));
        setNotice(`오디오 트랙 ${added.length}개를 작품에 내장했어요.`);
      }
    } catch (caught) {
      if (!controller.signal.aborted) {
        setError(toUiMessage(caught, '오디오 파일을 업로드하지 못했어요.'));
      }
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setUploadBusy(false);
      }
    }
  }

  const hasTsScripts = scriptModules.some(
    (m) => (m.language ?? inferScriptLanguage(m.id)) === 'ts'
  );

  const previewScriptRuntime = useMemo<CustomViewScriptRuntimeEnv | undefined>(() => {
    if (!work.scripts?.modules.length || hasTsScripts) return undefined;
    const modules = work.scripts.modules.map((m) => ({ id: m.id, js: m.source }));
    const digest = modules.map((m) => `${m.id}:${m.js.length}:${m.js}`).join('\0');
    return {
      workId: 'studio-preview',
      workTitle: 'Studio Preview',
      bundle: {
        entry: work.scripts.entry ?? modules[0]!.id,
        modules,
        digest,
        hooks: ['renderView'],
        auxEnabled: false,
      },
      audio: {
        tracks: audioTracks.map((t) => ({ id: t.id, kind: t.kind, title: t.title })),
        themes: Object.fromEntries(
          Object.entries(audioThemes).map(([id, th]) => [
            id,
            { label: th.label, trackIds: th.trackIds },
          ])
        ),
      },
      openings: work.openings.map((o) => ({
        id: o.id,
        title: o.title,
        ...(o.card?.routeId ? { routeId: o.card.routeId } : {}),
        ...(o.card?.language ? { language: o.card.language } : {}),
        ...(o.card?.group ? { group: o.card.group } : {}),
        ...(o.card?.summary ? { summary: o.card.summary } : {}),
        ...(o.card?.tags?.length ? { tags: [...o.card.tags] } : {}),
        ...(o.card?.recommended !== undefined ? { recommended: o.card.recommended } : {}),
        ...(o.hidden ? { hidden: true } : {}),
      })),
    };
  }, [work.scripts, hasTsScripts, audioTracks, audioThemes, work.openings]);

  return (
    <div className="native-section-body studio-wide-canvas">
      {fontPreviewCss ? <style>{fontPreviewCss}</style> : null}
      <div className="studio-prose-block">
        <div className="studio-field-head">
          <div>
            <h3 className="studio-field-label">{'커스텀 뷰와 스타일 및 미디어'}</h3>
            <p className="entity-helper-text">
              {
                '짧은 의미 태그(<ui:...>)로 격리된 Shadow DOM 뷰와 0토큰 상태 버튼을 렌더링하고, 작품 전용 CSS와 웹폰트 및 BGM/효과음을 .uimori 번들에 함께 내장해요.'
              }
            </p>
          </div>
          <SegmentedControl<SubTab>
            label="커스텀 뷰 및 미디어 하위 메뉴"
            value={subTab}
            onChange={setSubTab}
            options={[
              { value: 'views', label: `커스텀 뷰 (${views.length})` },
              { value: 'scripts', label: `스크립트 (${scriptModules.length})` },
              { value: 'css', label: '작품 CSS' },
              { value: 'fonts', label: `웹폰트 (${fonts.length})` },
              { value: 'audio', label: `오디오와 BGM (${audioTracks.length})` },
            ]}
          />
        </div>

        {(uploadBusy || notice || error) && (
          <div className="studio-prose-block">
            {uploadBusy && (
              <LoadingState presentation="inline" label="미디어 파일을 업로드하고 있어요…" />
            )}
            {notice && <NoticeBanner>{notice}</NoticeBanner>}
            {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
          </div>
        )}

        {subTab === 'views' && (
          <div className="studio-prose-block">
            <div className="form-actions">
              <button
                type="button"
                className="secondary"
                disabled={disabled || views.length >= 64}
                onClick={() => addCustomView()}
              >
                <AddIcon size={16} aria-hidden="true" />
                {'새 뷰 추가'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={disabled || views.length >= 64}
                onClick={() => addCustomView(STARTER_STATUS_VIEW)}
              >
                <AddIcon size={16} aria-hidden="true" />
                {'상태창과 0토큰 액션 예시 추가'}
              </button>
            </div>

            {views.length === 0 ? (
              <EmptyState title="정의된 커스텀 뷰가 없어요">
                {
                  '예시 템플릿을 추가해 짧은 <ui:status-card> 태그가 어떻게 격리된 Shadow DOM과 0토큰 상태 액션으로 렌더링되는지 바로 확인해 보세요.'
                }
              </EmptyState>
            ) : (
              <div className="studio-prose-block">
                <div className="form-actions" role="tablist" aria-label="커스텀 뷰 목록">
                  {views.map((v, idx) => (
                    <button
                      key={`view-tab-${idx}`}
                      type="button"
                      role="tab"
                      aria-selected={idx === (activeView ? views.indexOf(activeView) : 0)}
                      className={idx === selectedViewIdx ? '' : 'secondary'}
                      onClick={() => setSelectedViewIdx(idx)}
                    >
                      {`<ui:${v.tag}>`}
                    </button>
                  ))}
                </div>

                {activeView && (
                  <div className="studio-writing-sheet">
                    <div className="studio-field-head">
                      <strong>{`<ui:${activeView.tag}> (${activeView.title})`}</strong>
                      <button
                        type="button"
                        className="secondary"
                        disabled={disabled}
                        onClick={() => removeCustomView(views.indexOf(activeView))}
                      >
                        <DeleteIcon size={16} aria-hidden="true" />
                        {'이 뷰 삭제'}
                      </button>
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(13rem, 1fr))',
                        gap: '0.75rem',
                      }}
                    >
                      <label>
                        <span className="studio-field-label">{'태그 식별자 (ui: 뒤 이름)'}</span>
                        <DraftCommitInput
                          committedValue={activeView.tag}
                          disabled={disabled}
                          placeholder="status-card"
                          maxLength={32}
                          normalize={(raw) => {
                            const cleaned = raw
                              .toLowerCase()
                              .replace(/[^a-z0-9-]/gu, '')
                              .replace(/-+/gu, '-')
                              .replace(/^-|-$/gu, '')
                              .slice(0, 32);
                            if (!cleaned || !/^[a-z][a-z0-9-]*$/u.test(cleaned)) return null;
                            const activeIdx = views.indexOf(activeView);
                            const usedByOthers = new Set(
                              views.filter((_, i) => i !== activeIdx).map((v) => v.tag)
                            );
                            return uniqueSlug(usedByOthers, cleaned);
                          }}
                          onCommit={(cleaned) => {
                            updateViewAt(views.indexOf(activeView), (prev) => ({
                              ...prev,
                              tag: cleaned,
                            }));
                          }}
                        />
                      </label>
                      <label>
                        <span className="studio-field-label">{'뷰 이름'}</span>
                        <input
                          type="text"
                          value={activeView.title}
                          disabled={disabled}
                          maxLength={120}
                          onChange={(e) =>
                            updateViewAt(views.indexOf(activeView), (prev) => ({
                              ...prev,
                              title: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span className="studio-field-label">{'배치 방식'}</span>
                        <select
                          value={activeView.placement ?? 'block'}
                          disabled={disabled}
                          onChange={(e) => {
                            const nextPlacement = e.target.value as CustomViewPlacement;
                            updateViewAt(views.indexOf(activeView), (prev) => ({
                              ...prev,
                              placement: nextPlacement,
                              ...(nextPlacement === 'dock'
                                ? {
                                    includeInPrompt: false,
                                    dock: prev.dock ?? {
                                      label: prev.title,
                                      presentation: 'drawer',
                                      position: 'bottom-right',
                                    },
                                  }
                                : {}),
                            }));
                          }}
                        >
                          {CUSTOM_VIEW_PLACEMENTS.map((p) => (
                            <option key={p} value={p}>
                              {PLACEMENT_LABELS[p]}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    {activeView.placement === 'dock' && (
                      <div className="studio-prose-block studio-prose-divider">
                        <span className="studio-field-label">{'상시 크롬 독 설정'}</span>
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))',
                            gap: '0.75rem',
                          }}
                        >
                          <label>
                            <span className="studio-field-label">{'버튼 라벨'}</span>
                            <input
                              type="text"
                              value={activeView.dock?.label ?? ''}
                              disabled={disabled}
                              maxLength={40}
                              placeholder={activeView.title}
                              onChange={(e) =>
                                updateViewAt(views.indexOf(activeView), (prev) => ({
                                  ...prev,
                                  dock: {
                                    ...prev.dock,
                                    label: e.target.value || undefined,
                                  },
                                }))
                              }
                            />
                          </label>
                          <label>
                            <span className="studio-field-label">
                              {'아이콘 이름 (key, bag, shirt, image 등)'}
                            </span>
                            <input
                              type="text"
                              value={activeView.dock?.icon ?? ''}
                              disabled={disabled}
                              maxLength={32}
                              placeholder="layers"
                              onChange={(e) =>
                                updateViewAt(views.indexOf(activeView), (prev) => ({
                                  ...prev,
                                  dock: {
                                    ...prev.dock,
                                    icon: e.target.value.trim() || undefined,
                                  },
                                }))
                              }
                            />
                          </label>
                          <label>
                            <span className="studio-field-label">{'배지 상태 키 (선택)'}</span>
                            <input
                              type="text"
                              value={activeView.dock?.badgeStateKey ?? ''}
                              disabled={disabled}
                              maxLength={100}
                              placeholder="예: inventory"
                              onChange={(e) =>
                                updateViewAt(views.indexOf(activeView), (prev) => ({
                                  ...prev,
                                  dock: {
                                    ...prev.dock,
                                    badgeStateKey: e.target.value.trim() || undefined,
                                  },
                                }))
                              }
                            />
                          </label>
                          <label>
                            <span className="studio-field-label">{'패널 표시 형태'}</span>
                            <select
                              value={activeView.dock?.presentation ?? 'drawer'}
                              disabled={disabled}
                              onChange={(e) =>
                                updateViewAt(views.indexOf(activeView), (prev) => ({
                                  ...prev,
                                  dock: {
                                    ...prev.dock,
                                    presentation: e.target.value as CustomViewDockPresentation,
                                  },
                                }))
                              }
                            >
                              {CUSTOM_VIEW_DOCK_PRESENTATIONS.map((pres) => (
                                <option key={pres} value={pres}>
                                  {DOCK_PRESENTATION_LABELS[pres]}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span className="studio-field-label">{'버튼 위치'}</span>
                            <select
                              value={activeView.dock?.position ?? 'bottom-right'}
                              disabled={disabled}
                              onChange={(e) =>
                                updateViewAt(views.indexOf(activeView), (prev) => ({
                                  ...prev,
                                  dock: {
                                    ...prev.dock,
                                    position: e.target.value as CustomViewDockPosition,
                                  },
                                }))
                              }
                            >
                              {CUSTOM_VIEW_DOCK_POSITIONS.map((pos) => (
                                <option key={pos} value={pos}>
                                  {DOCK_POSITION_LABELS[pos]}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span className="studio-field-label">{'모바일 버튼 위치'}</span>
                            <select
                              value={activeView.dock?.mobilePosition ?? ''}
                              disabled={disabled}
                              onChange={(e) => {
                                const val = e.target.value;
                                updateViewAt(views.indexOf(activeView), (prev) => ({
                                  ...prev,
                                  dock: {
                                    ...prev.dock,
                                    mobilePosition: val
                                      ? (val as CustomViewDockCornerPosition)
                                      : undefined,
                                  },
                                }));
                              }}
                            >
                              <option value="">{'버튼 위치 따름'}</option>
                              {CUSTOM_VIEW_DOCK_CORNER_POSITIONS.map((pos) => (
                                <option key={pos} value={pos}>
                                  {DOCK_MOBILE_POSITION_LABELS[pos]}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span className="studio-field-label">{'패널 외곽 크롬'}</span>
                            <select
                              value={activeView.dock?.chrome ?? 'default'}
                              disabled={disabled}
                              onChange={(e) => {
                                const val = e.target.value as CustomViewDockChromeMode;
                                updateViewAt(views.indexOf(activeView), (prev) => ({
                                  ...prev,
                                  dock: {
                                    ...prev.dock,
                                    chrome: val === 'default' ? undefined : val,
                                  },
                                }));
                              }}
                            >
                              {CUSTOM_VIEW_DOCK_CHROME_MODES.map((mode) => (
                                <option key={mode} value={mode}>
                                  {DOCK_CHROME_LABELS[mode]}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span className="studio-field-label">{'정렬 순서'}</span>
                            <input
                              type="number"
                              value={activeView.dock?.order ?? 100}
                              disabled={disabled}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                if (!Number.isFinite(val)) return;
                                updateViewAt(views.indexOf(activeView), (prev) => ({
                                  ...prev,
                                  dock: {
                                    ...prev.dock,
                                    order: Math.round(val),
                                  },
                                }));
                              }}
                            />
                          </label>
                        </div>
                        <label className="ui-meta-row">
                          <Switch
                            checked={activeView.dock?.customTrigger === true}
                            disabled={disabled}
                            onChange={(e) =>
                              updateViewAt(views.indexOf(activeView), (prev) => ({
                                ...prev,
                                dock: {
                                  ...prev.dock,
                                  customTrigger: e.target.checked || undefined,
                                },
                              }))
                            }
                          />
                          <span>{'스크립트 커스텀 트리거 (renderView surface="trigger")'}</span>
                        </label>
                        <label className="ui-meta-row">
                          <Switch
                            checked={activeView.dock?.defaultOpen === true}
                            disabled={disabled}
                            onChange={(e) =>
                              updateViewAt(views.indexOf(activeView), (prev) => ({
                                ...prev,
                                dock: {
                                  ...prev.dock,
                                  defaultOpen: e.target.checked || undefined,
                                },
                              }))
                            }
                          />
                          <span>{'0턴 시작 시 자동으로 열기'}</span>
                        </label>
                      </div>
                    )}

                    <label>
                      <span className="studio-field-label">{'집필 모델용 한 줄 사용 지침'}</span>
                      <input
                        type="text"
                        value={activeView.description ?? ''}
                        disabled={disabled}
                        maxLength={400}
                        placeholder="예: 장면 말미에 체력, 장소, 긴장도를 요약할 때 사용하세요."
                        onChange={(e) =>
                          updateViewAt(views.indexOf(activeView), (prev) => ({
                            ...prev,
                            description: e.target.value || undefined,
                          }))
                        }
                      />
                    </label>

                    <label className="ui-meta-row">
                      <Switch
                        checked={activeView.includeInPrompt !== false}
                        disabled={disabled}
                        onChange={(e) =>
                          updateViewAt(views.indexOf(activeView), (prev) => ({
                            ...prev,
                            includeInPrompt: e.target.checked,
                          }))
                        }
                      />
                      <span>{'집필 프롬프트(<work_custom_views>)에 짧은 태그 서명 안내 포함'}</span>
                    </label>

                    <div className="studio-prose-block studio-prose-divider">
                      <div className="studio-field-head">
                        <span className="studio-field-label">
                          {`속성(Props) 정의 (${activeView.props?.length ?? 0})`}
                        </span>
                        <button
                          type="button"
                          className="secondary"
                          disabled={disabled || (activeView.props?.length ?? 0) >= 32}
                          onClick={() =>
                            updateViewAt(views.indexOf(activeView), (prev) => {
                              const existingProps = prev.props ?? [];
                              const used = new Set(existingProps.map((p) => p.name));
                              const name = uniqueSlug(used, 'prop');
                              const nextProp: NativeCustomViewProp = {
                                name,
                                type: 'string',
                                translatable: false,
                              };
                              return { ...prev, props: [...existingProps, nextProp] };
                            })
                          }
                        >
                          <AddIcon size={16} aria-hidden="true" />
                          {'속성 추가'}
                        </button>
                      </div>
                      {(activeView.props ?? []).map((prop, pIdx) => (
                        <div
                          key={`prop-row-${pIdx}`}
                          style={{
                            display: 'grid',
                            gridTemplateColumns:
                              'minmax(7rem, 1fr) 7rem minmax(7rem, 1fr) auto auto',
                            gap: '0.5rem',
                            alignItems: 'center',
                          }}
                        >
                          <DraftCommitInput
                            ariaLabel="속성 이름"
                            committedValue={prop.name}
                            disabled={disabled}
                            placeholder="propName"
                            maxLength={48}
                            normalize={(raw) => {
                              const cleaned = raw.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 48);
                              if (!cleaned || !/^[A-Za-z][A-Za-z0-9_-]*$/u.test(cleaned)) {
                                return null;
                              }
                              const usedByOthers = new Set(
                                (activeView.props ?? [])
                                  .filter((_, i) => i !== pIdx)
                                  .map((p) => p.name)
                              );
                              return uniqueSlug(usedByOthers, cleaned);
                            }}
                            onCommit={(cleaned) => {
                              updateViewAt(views.indexOf(activeView), (prev) => {
                                const list = [...(prev.props ?? [])];
                                list[pIdx] = { ...prop, name: cleaned };
                                return { ...prev, props: list };
                              });
                            }}
                          />
                          <select
                            aria-label="속성 타입"
                            value={prop.type ?? 'string'}
                            disabled={disabled}
                            onChange={(e) =>
                              updateViewAt(views.indexOf(activeView), (prev) => {
                                const list = [...(prev.props ?? [])];
                                list[pIdx] = {
                                  ...prop,
                                  type: e.target.value as CustomViewPropType,
                                };
                                return { ...prev, props: list };
                              })
                            }
                          >
                            {CUSTOM_VIEW_PROP_TYPES.map((t) => (
                              <option key={t} value={t}>
                                {t}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            aria-label="기본값"
                            value={prop.default ?? ''}
                            disabled={disabled}
                            placeholder="기본값 (선택)"
                            onChange={(e) =>
                              updateViewAt(views.indexOf(activeView), (prev) => {
                                const list = [...(prev.props ?? [])];
                                const raw = e.target.value;
                                list[pIdx] = {
                                  ...prop,
                                  ...(raw !== '' ? { default: raw } : { default: undefined }),
                                };
                                return { ...prev, props: list };
                              })
                            }
                          />
                          <label
                            className="ui-meta-row"
                            title="번역 시 이 속성 텍스트도 함께 번역"
                            style={{ whiteSpace: 'nowrap' }}
                          >
                            <input
                              type="checkbox"
                              checked={prop.translatable === true}
                              disabled={
                                disabled || prop.type === 'number' || prop.type === 'boolean'
                              }
                              onChange={(e) =>
                                updateViewAt(views.indexOf(activeView), (prev) => {
                                  const list = [...(prev.props ?? [])];
                                  list[pIdx] = { ...prop, translatable: e.target.checked };
                                  return { ...prev, props: list };
                                })
                              }
                            />
                            <span>{'번역'}</span>
                          </label>
                          <button
                            type="button"
                            className="secondary"
                            aria-label={`${prop.name} 속성 삭제`}
                            disabled={disabled}
                            onClick={() =>
                              updateViewAt(views.indexOf(activeView), (prev) => ({
                                ...prev,
                                props: (prev.props ?? []).filter((_, i) => i !== pIdx),
                              }))
                            }
                          >
                            <DeleteIcon size={14} aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>

                    <div className="studio-prose-block studio-prose-divider">
                      <p className="entity-helper-text">
                        {
                          '모든 커스텀 뷰의 HTML/SVG 마크업은 스크립트 탭의 renderView(ctx) 훅이 생성하고, 버튼 클릭은 data-ui-script="액션명"으로 onAction(ctx)에 전달해요.'
                        }
                      </p>
                      <label>
                        <span className="studio-field-label">
                          {
                            '뷰 전용 CSS (Shadow DOM 내부 격리, var(--_cv-paper|surface|ink|muted|border|accent) 테마 변수 연동)'
                          }
                        </span>
                        <textarea
                          className="studio-prose-area"
                          rows={7}
                          disabled={disabled}
                          value={activeView.css ?? ''}
                          onChange={(e) =>
                            updateViewAt(views.indexOf(activeView), (prev) => ({
                              ...prev,
                              css: e.target.value || undefined,
                            }))
                          }
                        />
                      </label>
                    </div>

                    <div className="studio-prose-block studio-prose-divider">
                      <div className="studio-field-head">
                        <span className="studio-field-label">
                          {'실시간 Shadow DOM 미리보기 (renderView 훅 실행)'}
                        </span>
                        <div className="form-actions">
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => setSubTab('scripts')}
                          >
                            {'스크립트 편집 열기'}
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => setPreviewState({ tension: 1 })}
                          >
                            {'미리보기 상태 초기화'}
                          </button>
                        </div>
                      </div>
                      <textarea
                        className="studio-prose-area"
                        rows={2}
                        aria-label="미리보기용 태그 예시"
                        value={activeSampleRaw}
                        onChange={(e) =>
                          setPreviewSampleByTag((prev) => ({
                            ...prev,
                            [activeView.tag]: e.target.value,
                          }))
                        }
                      />
                      {hasTsScripts ? (
                        <NoticeBanner>
                          {
                            'TypeScript 스크립트는 저장 후 실제 리더에서 서버 트랜스파일을 거쳐 렌더링돼요. JS 모듈은 여기서 바로 미리 볼 수 있어요.'
                          }
                        </NoticeBanner>
                      ) : !previewScriptRuntime ? (
                        <NoticeBanner>
                          {
                            '아직 스크립트 모듈이 없어요. 스크립트 탭에서 renderView(ctx)를 작성하면 이 자리에서 Shadow DOM 결과를 실시간으로 미리 볼 수 있어요.'
                          }
                        </NoticeBanner>
                      ) : (
                        previewOccurrence && (
                          <CustomViewSurface
                            view={activeView}
                            occurrence={previewOccurrence}
                            workViewCss={work.presentation?.css?.viewCss}
                            workState={previewState}
                            scriptRuntime={previewScriptRuntime}
                            interactive={false}
                          />
                        )
                      )}
                      <p className="entity-helper-text">
                        {`현재 미리보기 state: ${JSON.stringify(previewState)}`}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {subTab === 'scripts' && (
          <NativeWorkScriptsSubpanel work={work} disabled={disabled} onChangeWork={onChangeWork} />
        )}

        {subTab === 'css' && (
          <NativeWorkCssSubpanel work={work} disabled={disabled} onChangeWork={onChangeWork} />
        )}

        {subTab === 'fonts' && (
          <NativeWorkFontsSubpanel
            fonts={fonts}
            disabled={disabled}
            uploadBusy={uploadBusy}
            onUploadFiles={handleFontFiles}
            onChangeWork={onChangeWork}
          />
        )}

        {subTab === 'audio' && (
          <NativeWorkAudioSubpanel
            audioTracks={audioTracks}
            audioThemes={audioThemes}
            disabled={disabled}
            uploadBusy={uploadBusy}
            onUploadFiles={handleAudioFiles}
            onChangeWork={onChangeWork}
          />
        )}
      </div>
    </div>
  );
}
