import { UiError } from './ui-error.js';

import { toUiMessage } from './api-errors.js';
import { useEffect, useRef, useState } from 'react';
import type { Job, Source } from '../core/types.js';
import { useWindowViewport } from './window-viewport.js';
import { throwApiError } from './api.js';

export type PackagePresentation = {
  sourceRevision: string;
  sourceHash: string;
  format: 'plain-text' | 'risu-html';
  displayHints?: {
    charName?: string;
    userName?: string;
  };
  nativeAction?: {
    program?: string;
    sourceIdentity?: string;
    expectedHeadRevision: string;
    expectedHeadHash: string;
    expectedVariableRevision: number;
  };
  original: {
    text: string;
    changed: boolean;
    applied: string[];
    html?: string;
    css?: string;
  };
  request?: { text: string; changed: boolean; applied: string[] };
  translation?: {
    text: string;
    changed: boolean;
    applied: string[];
    html?: string;
    css?: string;
  };
  translationId: string | null;
  translationRevision: number | null;
  issues: string[];
};
export function usePackagePresentation(
  source: Source,
  translation: Job | undefined,
  enabled: boolean,
  refreshKey: string
) {
  const viewport = useWindowViewport(enabled);
  const sourceIdentity = `${source.chatId}:${source.id}`;
  const identity = `${sourceIdentity}:${source.hash}:${translation?.id ?? ''}:${translation?.revision ?? 0}:${translation?.status ?? ''}`;
  const key = `${identity}:${refreshKey}:${viewport?.width ?? ''}:${viewport?.height ?? ''}`;
  const sequence = useRef(0);
  const [result, setResult] = useState<{
    key: string;
    identity: string;
    sourceIdentity: string;
    data?: PackagePresentation;
    error?: string;
  }>();
  useEffect(() => {
    const requestId = ++sequence.current;
    if (!enabled) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const query = new URLSearchParams(
          viewport
            ? {
                viewportWidth: String(viewport.width),
                viewportHeight: String(viewport.height),
              }
            : {}
        );
        const response = await fetch(
          `/api/chats/${encodeURIComponent(source.chatId)}/sources/${encodeURIComponent(source.id)}/presentation?${query}`,
          { signal: controller.signal }
        );
        if (!response.ok) await throwApiError(response);
        const data = (await response.json()) as PackagePresentation;
        if (data.sourceRevision !== source.id || data.sourceHash !== source.hash)
          throw new UiError('표시 결과의 원문 저장본이 달라요.');
        if (!['plain-text', 'risu-html'].includes(data.format))
          throw new UiError('지원하지 않는 표시 형식이에요.');
        if (
          data.translation &&
          (data.translationId !== translation?.id ||
            data.translationRevision !== (translation?.revision ?? 0))
        )
          throw new UiError('표시 결과의 번역 저장본이 달라요.');
        if (!controller.signal.aborted && sequence.current === requestId)
          setResult({ key, identity, sourceIdentity, data });
      } catch (error) {
        if (!controller.signal.aborted && sequence.current === requestId)
          setResult({
            key,
            identity,
            sourceIdentity,
            error: `표시 변환을 적용하지 못해 저장된 본문을 표시해요. ${toUiMessage(error)}`,
          });
      }
    })();
    return () => {
      controller.abort();
    };
  }, [
    enabled,
    identity,
    sourceIdentity,
    key,
    viewport,
    source.chatId,
    source.id,
    source.hash,
    translation?.id,
    translation?.revision,
  ]);
  if (!enabled || result?.sourceIdentity !== sourceIdentity) return;
  if (result.identity === identity) return { ...result, pending: result.key !== key };
  return {
    ...result,
    pending: true,
    data: result.data && {
      ...result.data,
      translation: undefined,
      translationId: null,
      translationRevision: null,
    },
  };
}
export function PackagePresentationIssues({ data }: { data?: PackagePresentation }) {
  if (!data) return null;
  const kinds = [
    ...new Set(
      data.issues.map((issue) =>
        issue.startsWith('native-image-tag-evaluation:')
          ? 'native-image-tag-evaluation'
          : issue.startsWith('native-image-tag-unavailable:')
            ? 'native-image-tag-unavailable'
            : issue
      )
    ),
  ];
  return (
    <>
      {kinds.map((kind) => (
        <p key={kind} role="status" className="muted package-presentation-issue">
          {kind === 'native-image-guidance-evaluation'
            ? '이미지 표시 규칙을 해석하지 못해 선택한 이미지 중 일부를 생략했어요.'
            : kind === 'native-image-tag-evaluation'
              ? '카드의 이미지 표시 규칙을 적용하지 못해 선택한 이미지 중 일부를 생략했어요.'
              : kind === 'native-image-tag-unavailable'
                ? '선택한 이미지를 카드의 이미지 표시 규칙과 연결하지 못해 생략했어요.'
                : kind}
        </p>
      ))}
    </>
  );
}
