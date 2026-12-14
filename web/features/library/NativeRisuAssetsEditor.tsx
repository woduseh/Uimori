import { formatNumber } from '../../lib/format.js';
import { ImageMetadataFields } from './ImageMetadataFields.js';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { withPortraitImage } from './content-portrait.js';
import type { RisuContent } from '../../../core/risu-content.js';
import { analyzeAssetGroups, type AssetGroupBucket } from '../../../core/image-names.js';
import { PACKAGE_IMAGE_MIMES } from '../../../core/package-images.js';
import {
  addNativeRisuImage,
  nativeImageNames,
  removeNativeRisuImage,
  replaceNativeRisuImage,
  unmappedNativeAssetCount,
} from '../../../core/risu-native-assets.js';
import { uploadPackageImage } from './package-image-upload.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { Dialog } from '../../ui/Dialog.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { IconButton } from '../../ui/IconButton.js';
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DeleteIcon,
  ImageAddIcon,
  ImagesIcon,
  PersonaIcon,
  SearchIcon,
} from '../../ui/ui-icons.js';
import './content-picker.css';
import './native-risu-assets.css';
import '../../ui/deletion.css';
import { EmptyState } from '../../ui/EmptyState.js';

type Props = {
  value: RisuContent;
  onChange: (value: RisuContent) => void;
  onBusyChange?: (busy: boolean) => void;
};
const pageSize = 30;
const NARROW_WIDTH = 600;
const STANDALONE_GROUP_ID = '__standalone__';

function formatGroupLabel(group: AssetGroupBucket, index: number): string {
  const sample = group.prefixes[0]?.replace(/[_\-. ]+$/u, '') || `그룹 ${index + 1}`;
  return `${sample} 등 (${formatNumber(group.prefixes.length)}×${formatNumber(group.suffixes.length)})`;
}

export function NativeRisuAssetsEditor({ value, onChange, onBusyChange }: Props) {
  const scope = `${value.id}@${value.revision}`;
  const [narrow, setNarrow] = useState(false);
  const latest = useRef({ value, onChange, onBusyChange, scope, narrow });
  latest.current = { value, onChange, onBusyChange, scope, narrow };
  const upload = useRef<AbortController | null>(null),
    generation = useRef(0);
  const [query, setQuery] = useState(''),
    [selected, setSelected] = useState(''),
    [page, setPage] = useState(0),
    [viewMode, setViewMode] = useState<'all' | 'grouped'>('all'),
    [selectedGroupId, setSelectedGroupId] = useState(''),
    [prefixFilter, setPrefixFilter] = useState(''),
    [suffixFilter, setSuffixFilter] = useState('');
  const [uploadFailures, setUploadFailures] = useState<{ file: string; error: string }[]>([]);
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null),
    [removing, setRemoving] = useState(''),
    [dropActive, setDropActive] = useState(false),
    [area, setArea] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!area) return;
    const observer = new ResizeObserver(([entry]) =>
      setNarrow(entry!.contentRect.width < NARROW_WIDTH)
    );
    observer.observe(area);
    return () => observer.disconnect();
  }, [area]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Revision changes invalidate the ownership of uploads and local selection.
  useLayoutEffect(() => {
    generation.current++;
    setBusy(false);
    setSelected('');
    setQuery('');
    setPage(0);
    setViewMode('all');
    setSelectedGroupId('');
    setPrefixFilter('');
    setSuffixFilter('');
    setNotice(null);
    setError(null);
    setUploadFailures([]);
    setRemoving('');
    return () => {
      generation.current++;
      upload.current?.abort();
      upload.current = null;
      latest.current.onBusyChange?.(false);
    };
  }, [scope]);
  const change = (next: RisuContent) => {
    latest.current.value = next;
    latest.current.onChange(next);
  };
  async function filesChosen(files: File[], replacing?: string) {
    if (!files.length || upload.current) return;
    if (!replacing && (latest.current.value.images?.length ?? 0) + files.length > 2000) {
      setError('자료 하나에 이미지를 2,000개까지 등록할 수 있어요.');
      return;
    }
    const token = ++generation.current,
      owner = latest.current.scope,
      controller = new AbortController();
    upload.current = controller;
    setBusy(true);
    setError(null);
    setUploadFailures([]);
    setNotice(null);
    latest.current.onBusyChange?.(true);
    const current = () =>
      generation.current === token && latest.current.scope === owner && !controller.signal.aborted;
    let completed = 0;
    const failures: { file: string; error: string }[] = [];
    try {
      for (const file of files) {
        if (!current()) return;
        try {
          const image = await uploadPackageImage(file, controller.signal, 'both');
          if (!current()) return;
          const next = replacing
            ? replaceNativeRisuImage(latest.current.value, replacing, image)
            : addNativeRisuImage(latest.current.value, image);
          change(next);
          if (replacing || !latest.current.narrow) setSelected(replacing ?? image.id);
          completed++;
        } catch (cause) {
          if (!current()) return;
          failures.push({
            file: file.name,
            error: toUiMessage(cause, '이미지를 업로드하지 못했어요.'),
          });
        }
      }
      if (current()) {
        setNotice(
          replacing && completed
            ? '이미지를 교체했어요.'
            : `이미지 ${formatNumber(completed)}개를 추가했어요.`
        );
        setUploadFailures(failures.slice(0, 5));
      }
    } finally {
      if (current()) {
        upload.current = null;
        setBusy(false);
        latest.current.onBusyChange?.(false);
      }
    }
  }
  function setPortrait(imageId: string) {
    if (busy) return;
    const chosen = withPortraitImage(latest.current.value, imageId);
    if (!chosen) return;
    change(chosen.value);
    setError(null);
    setNotice(
      chosen.widenedUse
        ? '본문용 이미지의 사용 위치를 대표 이미지와 본문으로 바꿨어요.'
        : '대표 이미지로 지정했어요. 자료를 저장하면 반영돼요.'
    );
  }
  async function copyReference(imageId: string) {
    const current = latest.current.value;
    const name =
      nativeImageNames(current, imageId)[0] ??
      current.images?.find((image) => image.id === imageId)?.title ??
      '';
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(name);
      setError(null);
      setNotice('참조 이름을 복사했어요.');
    } catch {
      setNotice(null);
      setError('복사하지 못했어요.');
    }
  }
  const images = value.images ?? [],
    needle = query.trim().toLocaleLowerCase();
  const { imageNameMap, analysis } = useMemo(() => {
    const map = new Map<string, string[]>();
    const names: string[] = [];
    for (const image of images) {
      const nativeNames = nativeImageNames(value, image.id);
      const keys = nativeNames.length ? nativeNames : [image.title];
      map.set(image.id, keys);
      names.push(...keys);
    }
    return { imageNameMap: map, analysis: analyzeAssetGroups(names) };
  }, [images, value]);
  const hasGroups = analysis.groups.length > 0;
  const effectiveViewMode = hasGroups ? viewMode : 'all';
  const effectiveGroupId =
    selectedGroupId === STANDALONE_GROUP_ID && analysis.standalone.length > 0
      ? STANDALONE_GROUP_ID
      : analysis.groups.some((group) => group.id === selectedGroupId)
        ? selectedGroupId
        : (analysis.groups[0]?.id ?? STANDALONE_GROUP_ID);
  const activeGroup =
    effectiveGroupId === STANDALONE_GROUP_ID
      ? undefined
      : analysis.groups.find((group) => group.id === effectiveGroupId);
  const effectivePrefixFilter =
    activeGroup && activeGroup.prefixes.includes(prefixFilter) ? prefixFilter : '';
  const effectiveSuffixFilter =
    activeGroup && activeGroup.suffixes.includes(suffixFilter) ? suffixFilter : '';
  const allowedGroupNames = useMemo(() => {
    if (effectiveViewMode !== 'grouped') return null;
    if (effectiveGroupId === STANDALONE_GROUP_ID) return new Set(analysis.standalone);
    if (!activeGroup) return null;
    const prefixes = effectivePrefixFilter ? [effectivePrefixFilter] : activeGroup.prefixes;
    const suffixes = effectiveSuffixFilter ? [effectiveSuffixFilter] : activeGroup.suffixes;
    const allowed = new Set<string>();
    for (const prefix of prefixes) {
      for (const suffix of suffixes) allowed.add(prefix + suffix);
    }
    return allowed;
  }, [
    activeGroup,
    analysis.standalone,
    effectiveGroupId,
    effectivePrefixFilter,
    effectiveSuffixFilter,
    effectiveViewMode,
  ]);
  const found = images.filter((image) => {
    const keys = imageNameMap.get(image.id) ?? [image.title];
    if (allowedGroupNames && !keys.some((key) => allowedGroupNames.has(key))) return false;
    if (!needle) return true;
    return `${image.title} ${image.description} ${keys.join(' ')}`
      .toLocaleLowerCase()
      .includes(needle);
  });
  const estimatedCompressedTokens = Math.max(
    1,
    Math.ceil(analysis.compression.compressedChars / 3.5)
  );
  const currentPage = Math.min(page, Math.max(0, Math.ceil(found.length / pageSize) - 1));
  const active = images.find((image) => image.id === selected),
    pending = images.find((image) => image.id === removing);
  const missing = unmappedNativeAssetCount(value);
  const detail = (active: NonNullable<RisuContent['images']>[number]) => {
    const names = nativeImageNames(value, active.id);
    return (
      <>
        <img
          className="native-assets-preview"
          src={`/api/package-image-blobs/${active.blobHash}`}
          alt={active.title}
        />
        <ImageMetadataFields
          image={active}
          portrait={active.id === value.portraitImageId}
          onChange={(next) =>
            change({
              ...value,
              images: images.map((image) => (image.id === next.id ? next : image)),
            })
          }
        />
        <details>
          <summary>{'스크립트 참조 이름'}</summary>
          <code>{names.join(', ') || active.id}</code>
        </details>
        <div className="native-assets-actions">
          <label className={`secondary file-picker-button${busy ? ' is-disabled' : ''}`}>
            {'파일 교체'}
            <input
              type="file"
              accept={PACKAGE_IMAGE_MIMES.join(',')}
              disabled={busy}
              aria-label={'선택한 Risu 이미지 파일 교체'}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void filesChosen([file], active.id);
              }}
            />
          </label>
          <IconButton
            label={'선택한 에셋 삭제'}
            icon={DeleteIcon}
            disabled={busy}
            onClick={() => setRemoving(active.id)}
          />
          {!narrow && (
            <IconButton
              label={`${active.title} 닫기`}
              icon={CloseIcon}
              className="secondary"
              onClick={() => setSelected('')}
            />
          )}
        </div>
      </>
    );
  };
  return (
    <section
      ref={setArea}
      className="native-risu-assets"
      aria-label={'Risu 에셋 편집'}
      data-drop-active={dropActive || undefined}
      onDragOver={(event) => {
        if (busy || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDropActive(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropActive(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setDropActive(false);
        if (!busy) void filesChosen(Array.from(event.dataTransfer.files));
      }}
    >
      <div className="native-assets-toolbar">
        <label className="native-assets-search">
          <span className="sr-only">{'에셋 검색'}</span>
          <span className="content-picker-search-field">
            <SearchIcon size={18} aria-hidden="true" />
            <input
              type="search"
              value={query}
              placeholder={'에셋 이름으로 검색'}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.preventDefault();
              }}
            />
          </span>
        </label>
        {hasGroups && (
          <SegmentedControl<'all' | 'grouped'>
            label={'에셋 보기 방식'}
            size="compact"
            value={effectiveViewMode}
            options={[
              { value: 'all', label: '전체 보기' },
              { value: 'grouped', label: '구조별 보기' },
            ]}
            onChange={(next) => {
              setViewMode(next);
              setPage(0);
            }}
          />
        )}
        <label className={`secondary file-picker-button${busy ? ' is-disabled' : ''}`}>
          <ImageAddIcon size={18} aria-hidden="true" />
          {'이미지 추가'}
          <input
            type="file"
            multiple
            accept={PACKAGE_IMAGE_MIMES.join(',')}
            disabled={busy}
            aria-label={'Risu 이미지 추가'}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              void filesChosen(files);
            }}
          />
        </label>
      </div>
      {hasGroups && (
        <div className="native-assets-structure-summary" aria-label={'에셋 구조 요약'}>
          <span>
            {`총 ${formatNumber(images.length)}개, 구조 그룹 ${formatNumber(analysis.groups.length)}개`}
            {analysis.standalone.length > 0
              ? `, 단독 ${formatNumber(analysis.standalone.length)}개`
              : ''}
          </span>
          {analysis.compression.savedPercent > 0 && (
            <span className="native-assets-compression-badge">
              {`프롬프트 목록 압축 -${formatNumber(analysis.compression.savedPercent)}% (약 ${formatNumber(estimatedCompressedTokens)}토큰)`}
            </span>
          )}
        </div>
      )}
      {effectiveViewMode === 'grouped' && (
        <div className="native-assets-group-panel" data-narrow={narrow || undefined}>
          {(analysis.groups.length > 1 || analysis.standalone.length > 0) && (
            <div className="native-assets-group-tabs" role="group" aria-label={'에셋 구조 그룹'}>
              {analysis.groups.map((group, index) => (
                <button
                  key={group.id}
                  type="button"
                  className={`secondary native-assets-group-pill${effectiveGroupId === group.id ? ' is-active' : ''}`}
                  aria-pressed={effectiveGroupId === group.id}
                  onClick={() => {
                    setSelectedGroupId(group.id);
                    setPrefixFilter('');
                    setSuffixFilter('');
                    setPage(0);
                  }}
                >
                  <span>{formatGroupLabel(group, index)}</span>
                  <small>{formatNumber(group.count)}</small>
                </button>
              ))}
              {analysis.standalone.length > 0 && (
                <button
                  type="button"
                  className={`secondary native-assets-group-pill${effectiveGroupId === STANDALONE_GROUP_ID ? ' is-active' : ''}`}
                  aria-pressed={effectiveGroupId === STANDALONE_GROUP_ID}
                  onClick={() => {
                    setSelectedGroupId(STANDALONE_GROUP_ID);
                    setPrefixFilter('');
                    setSuffixFilter('');
                    setPage(0);
                  }}
                >
                  <span>{'단독 에셋'}</span>
                  <small>{formatNumber(analysis.standalone.length)}</small>
                </button>
              )}
            </div>
          )}
          {activeGroup && (
            <div className="native-assets-axis-filters">
              <label className="native-assets-axis-field">
                <span>{`접두사 축 (${formatNumber(activeGroup.prefixes.length)})`}</span>
                <select
                  aria-label={'접두사 축 필터'}
                  value={effectivePrefixFilter}
                  onChange={(event) => {
                    setPrefixFilter(event.target.value);
                    setPage(0);
                  }}
                >
                  <option value="">{`전체 (${formatNumber(activeGroup.prefixes.length)})`}</option>
                  {activeGroup.prefixes.map((prefix) => (
                    <option key={prefix} value={prefix}>
                      {prefix}
                    </option>
                  ))}
                </select>
              </label>
              <label className="native-assets-axis-field">
                <span>{`접미사 축 (${formatNumber(activeGroup.suffixes.length)})`}</span>
                <select
                  aria-label={'접미사 축 필터'}
                  value={effectiveSuffixFilter}
                  onChange={(event) => {
                    setSuffixFilter(event.target.value);
                    setPage(0);
                  }}
                >
                  <option value="">{`전체 (${formatNumber(activeGroup.suffixes.length)})`}</option>
                  {activeGroup.suffixes.map((suffix) => (
                    <option key={suffix} value={suffix}>
                      {suffix}
                    </option>
                  ))}
                </select>
              </label>
              {(effectivePrefixFilter || effectiveSuffixFilter) && (
                <button
                  type="button"
                  className="secondary native-assets-axis-reset"
                  onClick={() => {
                    setPrefixFilter('');
                    setSuffixFilter('');
                    setPage(0);
                  }}
                >
                  {'필터 초기화'}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {missing > 0 && (
        <p className="muted native-assets-unavailable">
          {`이미지로 읽지 못한 원문 에셋 ${formatNumber(Number(missing))}개는 보존하고 있어요. 이 화면에서는 편집할 수 없으며, 내장 파일이 누락된 자료는 CHARX 내보내기가 제한될 수 있어요.`}
        </p>
      )}
      {busy && (
        <LoadingState
          presentation="inline"
          label={'이미지를 업로드하고 있어요. 업로드가 끝난 뒤 저장해 주세요.'}
        />
      )}
      {notice && <NoticeBanner>{notice}</NoticeBanner>}
      {(error || uploadFailures.length > 0) && (
        <NoticeBanner tone="error" className="native-assets-error">
          {error && error}
          {uploadFailures.map((failure, index) => (
            <p key={index}>{`${failure.file}: ${failure.error}`}</p>
          ))}
        </NoticeBanner>
      )}
      <div className="native-assets-layout" data-narrow={narrow || undefined}>
        <div>
          <div className="native-assets-grid" aria-label={'Risu 이미지 목록'}>
            {found.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((image) => (
              <div
                key={image.id}
                className={`native-assets-tile${image.id === selected ? ' is-selected' : ''}`}
              >
                <button
                  type="button"
                  className="secondary native-assets-tile-select"
                  aria-pressed={image.id === selected}
                  onClick={() => setSelected(image.id === selected ? '' : image.id)}
                >
                  <img
                    src={`/api/package-image-blobs/${image.blobHash}`}
                    alt=""
                    loading="lazy"
                    draggable={false}
                  />
                  <span>{image.title}</span>
                  {image.id === selected && (
                    <CheckIcon className="native-assets-selected" size={16} aria-hidden="true" />
                  )}
                  {image.id === value.portraitImageId && <small>{'대표 이미지'}</small>}
                </button>
                <ActionMenu label={`${image.title} 작업`} className="native-assets-tile-menu">
                  <div className="action-menu-group">
                    <button
                      type="button"
                      disabled={busy || image.id === value.portraitImageId}
                      onClick={() => setPortrait(image.id)}
                    >
                      <PersonaIcon size={18} aria-hidden="true" />
                      {'대표 이미지로 지정'}
                    </button>
                    <button type="button" onClick={() => void copyReference(image.id)}>
                      <CopyIcon size={18} aria-hidden="true" />
                      {'참조 이름 복사'}
                    </button>
                  </div>
                  <div className="action-menu-group">
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => setRemoving(image.id)}
                    >
                      <DeleteIcon size={18} aria-hidden="true" />
                      {'에셋 삭제'}
                    </button>
                  </div>
                </ActionMenu>
              </div>
            ))}
          </div>
          {!found.length && (
            <EmptyState
              icon={ImagesIcon}
              title={images.length ? '조건에 맞는 에셋이 없어요.' : '등록한 이미지가 없어요.'}
              actions={
                (query || effectivePrefixFilter || effectiveSuffixFilter) && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      setQuery('');
                      setPrefixFilter('');
                      setSuffixFilter('');
                      setPage(0);
                    }}
                  >
                    {'검색과 필터 지우기'}
                  </button>
                )
              }
            >
              {!images.length && '이미지 파일을 이 영역에 끌어 놓아도 추가돼요.'}
            </EmptyState>
          )}
          {found.length > pageSize && (
            <div className="native-assets-pages">
              <button
                type="button"
                className="secondary"
                disabled={!currentPage}
                onClick={() => setPage(currentPage - 1)}
              >
                {'이전'}
              </button>
              <span>
                {currentPage + 1} / {Math.ceil(found.length / pageSize)}
              </span>
              <button
                type="button"
                className="secondary"
                disabled={(currentPage + 1) * pageSize >= found.length}
                onClick={() => setPage(currentPage + 1)}
              >
                {'다음'}
              </button>
            </div>
          )}
        </div>
        {!narrow && (
          <aside className="native-assets-detail" aria-label={'선택한 에셋'}>
            {active ? (
              detail(active)
            ) : (
              <p className="native-assets-detail-empty">
                {'에셋을 선택하면 이름과 설명을 편집할 수 있어요.'}
              </p>
            )}
          </aside>
        )}
      </div>
      <Dialog
        open={narrow && !!active}
        title={active?.title ?? '선택한 에셋'}
        onClose={() => setSelected('')}
        scopeKey={scope}
        className="native-assets-detail-dialog"
      >
        {active && <div className="native-assets-detail">{detail(active)}</div>}
      </Dialog>
      <Dialog
        open={!!pending}
        title={'이 에셋을 자료에서 제거할까요?'}
        variant="confirmation"
        className="delete-dialog"
        onClose={() => setRemoving('')}
        scopeKey={scope}
        role="alertdialog"
      >
        <p>
          {`${pending ? nativeImageNames(value, pending.id).join(', ') || pending.title : ''} 이미지와 이 자료의 에셋 연결을 제거해요. 원본 파일은 삭제하지 않아요.`}
        </p>
        <p className="muted">
          {
            '본문, 로어, HTML, 스크립트에서 이 에셋을 참조하는 이름은 그대로 남아요. 제거하면 해당 이미지가 표시되지 않을 수 있어요.'
          }
        </p>
        <div className="form-actions">
          <button type="button" className="secondary" onClick={() => setRemoving('')}>
            {'취소'}
          </button>
          <button
            type="button"
            className="delete-button"
            onClick={() => {
              if (!pending || busy) return;
              try {
                change(removeNativeRisuImage(latest.current.value, pending.id));
                setSelected('');
                setRemoving('');
                setNotice('자료에서 제거했어요.');
                setError(null);
                setUploadFailures([]);
              } catch (cause) {
                setRemoving('');
                setError(toUiMessage(cause, '제거하지 못했어요.'));
              }
            }}
          >
            {'에셋 삭제'}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
