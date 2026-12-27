import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import {
  resolveCustomViewProps,
  type CustomViewMetaContext,
  type NativeCustomViewDefinition,
  type ParsedCustomViewOccurrence,
} from '../../../core/custom-views.js';
import {
  WORK_SCRIPT_HOST_API_VERSION,
  type ReaderWorkScriptBundle,
  type ScriptRenderViewPayload,
  type WorkScriptAudioSummary,
  type WorkScriptEntitySummary,
  type WorkScriptImageEntry,
  type WorkScriptOpeningSummary,
} from '../../../core/work-script-types.js';
import {
  buildRenderViewCacheKey,
  readCachedWorkViewRender,
  renderWorkViewInWorker,
} from './work-script-client.js';

export type CustomViewScriptRuntimeEnv = {
  workId: string;
  workTitle: string;
  bundle?: ReaderWorkScriptBundle;
  images?: readonly WorkScriptImageEntry[];
  audio?: WorkScriptAudioSummary;
  entities?: readonly WorkScriptEntitySummary[];
  openings?: readonly WorkScriptOpeningSummary[];
};

export type CustomViewRenderProps = {
  view: NativeCustomViewDefinition;
  occurrence: ParsedCustomViewOccurrence;
  workControls?: Record<string, unknown> | null;
  workState?: Record<string, unknown> | null;
  workStateReady?: boolean;
  viewMeta?: CustomViewMetaContext;
  scriptRuntime?: CustomViewScriptRuntimeEnv;
  imageAliases?: Readonly<Record<string, string | null | undefined>>;
  disableBotAssets?: boolean;
  chatId?: string;
};

const EMPTY_AUDIO: WorkScriptAudioSummary = { tracks: [], themes: {} };

type ViewRender = {
  key: string;
  scope: string;
  html: string | null;
  css?: string;
  error?: string;
};

export function useCustomViewRender({
  view,
  occurrence,
  workControls,
  workState,
  workStateReady = true,
  viewMeta,
  scriptRuntime,
  imageAliases,
  disableBotAssets = false,
  chatId,
}: CustomViewRenderProps) {
  const bundle = scriptRuntime?.bundle;
  const scope = `${chatId ?? ''}:${view.tag}`;
  const request = useMemo(() => {
    if (!bundle?.modules.length || !scriptRuntime || !workStateReady) return null;
    const cleanAliases: Record<string, string> = {};
    if (!disableBotAssets && imageAliases) {
      for (const [k, v] of Object.entries(imageAliases)) {
        if (typeof v === 'string') cleanAliases[k] = v;
      }
    }
    const openings = scriptRuntime.openings ?? [];
    const payload: ScriptRenderViewPayload = {
      tag: view.tag,
      placement: view.placement ?? 'block',
      props: resolveCustomViewProps(view, occurrence.attrs),
      slots: { ...occurrence.slots },
      state: workState ?? {},
      controls: workControls ?? {},
      meta: {
        hostApi: WORK_SCRIPT_HOST_API_VERSION,
        ...(chatId ? { chatId } : {}),
        canChangeOpening: Boolean(viewMeta?.canChangeOpening),
        openingId: viewMeta?.openingId ?? null,
        openingTitle: viewMeta?.openingTitle ?? null,
        userName: viewMeta?.userName || 'User',
        sceneCount: viewMeta?.sceneCount ?? 0,
        turnNumber: viewMeta?.turnNumber ?? 0,
        bgm: viewMeta?.bgm ?? null,
        openings: [...openings],
      },
      work: {
        id: scriptRuntime.workId,
        title: scriptRuntime.workTitle,
        openingIds: openings.map((o) => o.id),
        openings: [...openings],
      },
      imageAliases: cleanAliases,
      images: disableBotAssets ? [] : [...(scriptRuntime.images ?? [])],
      audio: scriptRuntime.audio ?? EMPTY_AUDIO,
      entities: [...(scriptRuntime.entities ?? [])],
      sceneText: viewMeta?.sceneText ?? '',
      recentScenes: viewMeta?.recentScenes ? [...viewMeta.recentScenes] : [],
    };
    return {
      bundle,
      payload,
      disableBotAssets,
      cacheKey: buildRenderViewCacheKey(bundle.digest, payload, disableBotAssets),
    };
  }, [
    bundle,
    scriptRuntime,
    disableBotAssets,
    imageAliases,
    view,
    occurrence.attrs,
    occurrence.slots,
    workState,
    workStateReady,
    workControls,
    chatId,
    viewMeta,
  ]);

  const [render, setRender] = useState<ViewRender | null>(() => {
    if (!request) return null;
    const hit = readCachedWorkViewRender(request.cacheKey);
    return hit?.ok ? { key: request.cacheKey, scope, html: hit.html, css: hit.css } : null;
  });

  // Keep the last successful view during refreshes in the same chat. A warm mount or
  // an equivalent payload from a fresh reader response needs no second commit.
  const active = bundle?.modules.length && render?.scope === scope ? render : null;
  const alreadyRendered = useEffectEvent((key: string) => active?.key === key && !active.error);
  useEffect(() => {
    if (!request || alreadyRendered(request.cacheKey)) return;
    let cancelled = false;
    void renderWorkViewInWorker(request).then((result) => {
      if (cancelled) return;
      const key = request.cacheKey;
      setRender(
        result.ok
          ? { key, scope, html: result.html, css: result.css }
          : { key, scope, html: null, error: result.message }
      );
    });
    return () => {
      cancelled = true;
    };
  }, [request, scope]);

  return {
    html: active?.html ?? '',
    css: active?.css,
    error: active && active.key === request?.cacheKey ? active.error : undefined,
  };
}
