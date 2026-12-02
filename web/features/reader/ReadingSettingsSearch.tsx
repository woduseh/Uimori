import { useRef, useState, type ReactNode } from 'react';

import { SettingsSearch, hasSettingsSearch } from '../settings/SettingsSearch.js';

export function ReadingSettingsSearch({
  searchable,
  children,
}: {
  searchable: boolean;
  children: ReactNode;
}) {
  const [search, setSearch] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const items = [
    { id: 'font', label: '본문 글꼴', terms: `${'기본 고딕'} ${'명조'}` },
    { id: 'size', label: '본문 크기', terms: '글자 크기 글씨 크기 폰트 크기' },
    { id: 'width', label: '본문 폭' },
    { id: 'navigator', label: '장면 내비게이터 표시', terms: '장면 내비게이터' },
    {
      id: 'response',
      label: '응답 표시 방식',
      terms: `${'실시간 표시'} ${'완료 후 한 번에 표시'}`,
    },
    {
      id: 'language',
      label: '새 원고의 기본 보기',
      terms: `${'번역'} ${'한국어 번역'} ${'원문'}`,
    },
    { id: 'illustrations', label: '삽화 기본 표시', terms: '삽화 표시' },
    {
      id: 'style',
      label: '읽기 스타일',
      terms: `${'여유롭게'} ${'대사 중심'}`,
    },
    { id: 'emphasis', label: '인용 강조' },
    { id: 'line-spacing', label: '줄 간격' },
    { id: 'paragraph-spacing', label: '문단 간격' },
    { id: 'dialogue', label: '대사 줄바꿈' },
    { id: 'thought', label: '생각 줄바꿈' },
    { id: 'punctuation', label: '표기별 스타일' },
    { id: 'reset', label: '읽기 스타일 초기화' },
  ];
  function select(id: string) {
    requestAnimationFrame(() => {
      const target = root.current?.querySelector<HTMLElement>(`[data-reading-setting="${id}"]`);
      if (!target) return;
      const details = target.closest('details');
      if (details) details.open = true;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
    });
  }
  return (
    <div className="settings-stack reading-preferences" ref={root}>
      {searchable && (
        <SettingsSearch value={search} onChange={setSearch} items={items} onSelect={select} />
      )}
      <div
        className="settings-stack reading-settings-content"
        hidden={searchable && hasSettingsSearch(search)}
      >
        {children}
      </div>
    </div>
  );
}
