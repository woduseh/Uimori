import { useContext } from 'react';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { PreferenceSyncContext } from './user-preferences-sync.js';
import type { PreferenceName } from './user-preference-storage.js';
import './preference-sync-notice.css';

const labels: Record<PreferenceName, string> = {
  readability: '읽기 스타일',
  readingLanguage: '원고의 기본 보기',
  responseDisplay: '응답 표시 방식',
  illustrationsCollapsed: '삽화 기본 표시',
  workDesignEnabled: '작품 고유 디자인',
  visualDensity: '화면 연출',
  visualScale: '이미지 크기',
  favoriteThemes: '테마 즐겨찾기',
  botTreeSort: '봇 정렬 기준',
  botTreeOrder: '봇 순서',
};

export function PreferenceSyncNotice() {
  const sync = useContext(PreferenceSyncContext);
  if (!sync?.issue) return null;
  const review = Array.isArray(sync.issue) ? sync.issue : null;
  return (
    <NoticeBanner
      className="preference-sync-notice"
      label="설정 동기화"
      actions={
        <>
          <button
            type="button"
            onClick={() => (review ? sync.resolveReview(true) : void sync.retry())}
          >
            {review ? '이 기기 설정 반영' : '다시 시도'}
          </button>
          {review && (
            <button type="button" onClick={() => sync.resolveReview(false)}>
              서버 설정 사용
            </button>
          )}
        </>
      }
    >
      {review ? (
        <>
          <strong>{review.map((key) => labels[key]).join(', ')}</strong> 설정이 서버와 달라요. 어느
          쪽을 사용할까요?
        </>
      ) : sync.issue === 'read' ? (
        '서버 설정을 불러오지 못해 이 기기의 설정을 사용하고 있어요.'
      ) : (
        '설정 변경을 이 기기에 보관했어요. 다른 기기에는 아직 반영되지 않았어요.'
      )}
    </NoticeBanner>
  );
}
