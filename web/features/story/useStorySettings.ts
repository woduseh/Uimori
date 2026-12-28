import { useMemo, useRef, useState } from 'react';
import { chatEndpoints, chatSettingsEndpoints, libraryEndpoints } from '#contracts';
import type { ChatOptionState } from '../../../core/chat-options.js';
import {
  canUseContentAs,
  type Content,
  type CurrentPrompt,
  type PromptWorkspace,
} from '../../../core/product.js';
import {
  combinationOwner,
  matchesPromptCombination,
  mergePromptCombinationFixedValues,
} from '../../../core/prompt-combinations.js';
import { callEndpoint, definiteRejection } from '../../lib/api.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { refValue } from '../library/content-ref.js';
import { packageResolveKey, readAttachmentSummaries } from './package-resolve.js';
import { isModelSelectable } from '../providers/model-selection.js';
import { UiError } from '../../lib/ui-error.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import type { StorySession } from './useStory.js';

export function useStorySettings(session: StorySession, promptWorkspace: PromptWorkspace | null) {
  const {
    view: { chat: selected },
    navigation,
    loader,
    queries,
    profileDirty,
    setError,
    setCaughtError,
    setNotice,
  } = session;
  const { library, contentByRef } = queries;
  const { detail } = loader;
  const [quickBusy, setQuickBusy] = useState(false);
  const quickLock = useRef(false);
  const currentPrompt: CurrentPrompt | undefined = useMemo(
    () =>
      queries.pinnedPromptId
        ? queries.pinnedPrompt
          ? {
              presetId: queries.pinnedPrompt.id,
              title: queries.pinnedPrompt.title,
              program: queries.pinnedPrompt.program,
              values: queries.pinnedPrompt.values ?? {},
            }
          : undefined
        : promptWorkspace?.main,
    [queries.pinnedPromptId, queries.pinnedPrompt, promptWorkspace?.main]
  );
  async function quickChange(
    kind: 'combination' | 'persona' | 'module' | 'module-remove' | 'model',
    value: string
  ) {
    if (
      !detail?.profile ||
      detail.chat.id !== selected ||
      !library ||
      profileDirty ||
      quickLock.current
    )
      return;
    const chatId = detail.chat.id;
    const profile = detail.profile;
    const epoch = navigation.current.epoch;
    quickLock.current = true;
    setQuickBusy(true);
    setError(null);
    setNotice(null);
    let modelWriteAttempted = false;
    let completion = '다음 요청에 적용할 설정을 저장했어요.';
    try {
      if (kind === 'model') {
        const model = library.models.find((item) => item.id === value);
        if (value && (!model || !isModelSelectable(model, library.models, library.connections)))
          throw new UiError('선택한 모델을 사용할 수 없어요.');
        if ((profile.pinned?.mainModel?.id ?? '') === value) return true;
        modelWriteAttempted = true;
        const { mainModel: _mainModel, ...pinned } = profile.pinned ?? {};
        await callEndpoint(chatEndpoints.updateProfile, {
          chatId,
          expectedRevision: profile.revision,
          pinned: model ? { ...pinned, mainModel: { id: model.id } } : pinned,
        });
        if (navigation.current.chat !== chatId || navigation.current.epoch !== epoch) return false;
        try {
          const refreshed = await loader.refresh(chatId);
          if (refreshed && navigation.current.chat === chatId && navigation.current.epoch === epoch)
            setNotice('다음 요청에 적용할 설정을 저장했어요.');
        } catch {
          if (navigation.current.chat === chatId && navigation.current.epoch === epoch)
            setError('모델은 저장했지만 채팅을 불러오지 못했어요.');
        }
        return navigation.current.chat === chatId && navigation.current.epoch === epoch;
      }
      if (kind === 'combination') {
        if (!value) {
          const state = (await callEndpoint(chatSettingsEndpoints.readOptions, {
            chatId,
          })) as ChatOptionState;
          await callEndpoint(chatSettingsEndpoints.fixOptions, {
            chatId,
            expectedRevision: state.revision,
            operationId: crypto.randomUUID(),
            binding: state.binding,
            values: mergePromptCombinationFixedValues(state.program, state.fixedValues, {}),
          });
          void appQueryClient.invalidateQueries({ queryKey: queryKeys.chatOptionsPrefix });
          completion = '이 채팅의 옵션 고정을 해제하고 기본 설정을 따라요.';
        } else {
          const preset = library.promptCombinations?.find((c) => refValue(c) === value);
          if (
            !preset ||
            !promptWorkspace ||
            !currentPrompt ||
            !matchesPromptCombination(
              preset,
              combinationOwner(currentPrompt, 'main'),
              'main',
              currentPrompt.program
            )
          )
            throw new UiError('현재 프롬프트와 옵션 정의가 일치하는 옵션 프리셋을 선택해 주세요.');
          const state = (await callEndpoint(chatSettingsEndpoints.readOptions, {
            chatId,
          })) as ChatOptionState;
          if (
            !matchesPromptCombination(
              preset,
              combinationOwner(currentPrompt, 'main'),
              'main',
              state.program
            )
          )
            throw new UiError(
              '채팅의 창작 프롬프트가 바뀌었어요. 옵션 프리셋을 다시 확인해 주세요.'
            );
          await callEndpoint(chatSettingsEndpoints.fixOptions, {
            chatId,
            expectedRevision: state.revision,
            operationId: crypto.randomUUID(),
            binding: state.binding,
            values: mergePromptCombinationFixedValues(
              state.program,
              state.fixedValues,
              preset.values
            ),
          });
          void appQueryClient.invalidateQueries({ queryKey: queryKeys.chatOptionsPrefix });
          completion = `“${preset.title}” 옵션 프리셋을 적용했어요.`;
        }
      } else if (kind === 'module') {
        let module = queries.libraryByRef?.get(value);
        if (!module) {
          const separator = value.lastIndexOf('@');
          const id = value.slice(0, separator);
          const revision = Number(value.slice(separator + 1));
          if (separator <= 0 || !Number.isSafeInteger(revision) || revision < 1)
            throw new UiError('추가할 모듈을 다시 선택해 주세요.');
          module = (await callEndpoint(libraryEndpoints.readContent, { id })) as Content;
        }
        if (navigation.current.chat !== chatId || navigation.current.epoch !== epoch) return false;
        if (!canUseContentAs(module, 'module'))
          throw new UiError('추가할 모듈을 찾지 못했어요. 서재를 다시 확인해 주세요.');
        const existing = profile.packageAttachments ?? [];
        if (existing.some((item) => item.id === module.id && item.role === 'module'))
          throw new UiError('이미 연결한 모듈이에요. 채팅 설정에서 확인해 주세요.');
        const nextAttachments = [
          ...existing,
          { id: module.id, revision: module.revision, role: 'module' as const },
        ];
        if (!(await saveModules(nextAttachments))) return false;
        completion = `“${module.title}” 모듈을 이 채팅에 추가했어요.`;
      } else if (kind === 'module-remove') {
        const existing = profile.packageAttachments ?? [];
        const removed = existing.find((item) => item.id === value && item.role === 'module');
        if (!removed) return true;
        const nextAttachments = existing.filter(
          (item) => !(item.id === value && item.role === 'module')
        );
        if (!(await saveModules(nextAttachments))) return false;
        const title = library.contents.find((item) => item.id === value)?.title;
        completion = title
          ? `“${title}” 모듈을 이 채팅에서 해제했어요.`
          : '모듈을 이 채팅에서 해제했어요.';
      } else {
        const persona = contentByRef(value);
        if (value && (!persona || !canUseContentAs(persona, 'persona')))
          throw new UiError('선택한 페르소나를 찾지 못했어요.');
        const packageAttachments = (profile.packageAttachments ?? []).filter(
          (r) => r.role !== 'persona'
        );
        if (persona)
          packageAttachments.push({ id: persona.id, revision: persona.revision, role: 'persona' });
        await callEndpoint(chatEndpoints.updateProfile, {
          chatId,
          expectedRevision: profile.revision,
          packageAttachments,
        });
      }
      if (navigation.current.chat === chatId) setNotice(completion);
      await loader.refresh(chatId);
      return true;
    } catch (error) {
      if (
        navigation.current.chat === chatId &&
        (kind !== 'model' || navigation.current.epoch === epoch)
      )
        if (kind === 'model' && modelWriteAttempted && !definiteRejection(error))
          setError('모델 설정을 저장하지 못했어요. 다시 시도해 주세요.');
        else setCaughtError(error, '설정을 저장하지 못했어요.');
      await loader.refresh(chatId).catch(() => undefined);
      return false;
    } finally {
      quickLock.current = false;
      setQuickBusy(false);
    }
    async function saveModules(nextAttachments: NonNullable<typeof profile.packageAttachments>) {
      const resolved = await readAttachmentSummaries(nextAttachments);
      if (navigation.current.chat !== chatId || navigation.current.epoch !== epoch) return false;
      await callEndpoint(chatEndpoints.updateProfile, {
        chatId,
        expectedRevision: profile.revision,
        packageAttachments: nextAttachments,
      });
      appQueryClient.setQueryData(
        queryKeys.packageResolve(packageResolveKey(chatId, nextAttachments)),
        resolved
      );
      return true;
    }
  }

  const attachmentsReady =
    !!detail?.profile &&
    (detail.profile.packageAttachments ?? []).every((ref) => !!contentByRef(refValue(ref)));
  function packageContent(role: string) {
    const ref = detail?.profile?.packageAttachments?.find((item) => item.role === role);
    return ref ? contentByRef(refValue(ref)) : undefined;
  }
  return {
    bot: packageContent('bot'),
    persona: packageContent('persona'),
    profileAsset: detail?.assets?.find((asset) => asset.allowedUse !== 'inline'),
    currentPrompt,
    attachmentsReady,
    quickBusy,
    quickChange: useStableHandler(quickChange),
  };
}
