import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useRef, useState } from 'react';
import type { PromptPreset, PromptRole } from '../core/product.js';
import { promptEndpoints } from '#contracts';
import { callEndpoint } from './api.js';
import { Dialog } from './Dialog.js';
import { AddIcon } from './ui-icons.js';
import { IconButton } from './IconButton.js';
import './prompt-templates.css';
import { useRetryableEffect } from './useRetryableEffect.js';

type PromptTemplateSummary = {
  id: string;
  title: string;
  role: PromptRole;
};
const descriptions: Record<string, string> = {
  pheme: 'v5.6.0. 인물과 대화하며 이야기를 이어 가요.',
  'pheme-novel': 'v5.6.0. 요청한 장면이나 회차를 소설 원고로 써요.',
  hermeneia: 'v1.2.0. 원문의 의미와 문체를 살려 한국어로 번역해요.',
};
export type PromptTemplate = PromptTemplateSummary & Pick<PromptPreset, 'program' | 'values'>;

export function PromptTemplatesDialog({
  open,
  busy,
  onClose,
  onAdd,
  onAdded,
  onError,
}: {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  onAdd: (id: string) => Promise<PromptPreset | null>;
  onAdded: (preset: PromptPreset) => void;
  onError: (error: string | null) => void;
}) {
  const [templates, setTemplates] = useState<PromptTemplateSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [adding, setAdding] = useState<PromptTemplateSummary | null>(null);
  const [failure, setFailure] = useState<{
    template: PromptTemplateSummary;
    error: string;
  } | null>(null);
  const lock = useRef(false);
  const current = useRef({ open, onAdded, onError });
  current.current = { open, onAdded, onError };
  const retryLoad = useRetryableEffect(() => {
    if (!open) return;
    let active = true;
    setTemplates(null);
    setLoadError(null);
    setFailure(null);
    void callEndpoint(promptEndpoints.listTemplates)
      .then((items) => {
        if (active) setTemplates(items);
      })
      .catch((error: unknown) => {
        if (active) setLoadError(toUiMessage(error));
      });
    return () => {
      active = false;
    };
  }, [open]);
  async function add(template: PromptTemplateSummary) {
    if (lock.current || busy) return;
    lock.current = true;
    setAdding(template);
    setFailure(null);
    try {
      const preset = await onAdd(template.id);
      if (preset && current.current.open) current.current.onAdded(preset);
    } catch (error) {
      const shown = toUiMessage(error);
      if (current.current.open) setFailure({ template, error: shown });
      else current.current.onError(shown);
    } finally {
      lock.current = false;
      setAdding(null);
    }
  }
  const pending = busy || adding !== null;
  return (
    <Dialog open={open} title={'템플릿'} className="prompt-templates-dialog" onClose={onClose}>
      {loadError || templates === null ? (
        <LoadingState
          presentation="placeholder"
          loading={!loadError}
          error={loadError}
          errorLabel={'기본 프롬프트를 불러오지 못했어요.'}
          label={'기본 프롬프트를 불러오는 중이에요…'}
          onRetry={retryLoad}
        />
      ) : (
        <ul className="prompt-template-list" aria-label={'기본 프롬프트 목록'}>
          {templates.map((template) => (
            <li key={template.id} className="prompt-template-row">
              <div className="prompt-template-copy">
                <h3>{template.title}</h3>
                <span className="muted">{template.role === 'translation' ? '번역' : '창작'}</span>
                {Object.hasOwn(descriptions, template.id) && <p>{descriptions[template.id]}</p>}
              </div>
              <IconButton
                type="button"
                className="secondary"
                icon={AddIcon}
                label={`${template.title} 추가`}
                disabled={pending}
                onClick={() => void add(template)}
              />
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <LoadingState
          presentation="inline"
          label={`${adding.title} 프롬프트를 추가하는 중이에요…`}
        />
      )}
      {failure && (
        <div className="prompt-templates-error">
          <NoticeBanner
            tone="error"
            actions={
              <button
                type="button"
                className="secondary"
                disabled={pending}
                aria-label={`${failure.template.title} 다시 추가`}
                onClick={() => void add(failure.template)}
              >
                {'다시 시도'}
              </button>
            }
          >
            {`프롬프트를 추가하지 못했어요. ${failure.error}`}
          </NoticeBanner>
        </div>
      )}
    </Dialog>
  );
}
