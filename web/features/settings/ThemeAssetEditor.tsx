import { Copy, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import {
  MAX_THEME_ASSETS,
  themeAssetVariable,
  type ThemeAsset,
  type ThemeAssetKind,
} from '../../../core/themes.js';
import { IMAGE_INPUT_MAX_BYTES, MAX_FONT_BYTES } from '#contracts';
import { appErrorUiMessage } from '../../lib/api-errors.js';

import { IconButton } from '../../ui/IconButton.js';
import { FieldError, useFormFieldIds } from '../../ui/FormField.js';

import { TransientNotice } from '../../ui/TransientNotice.js';
import { readImportSource } from '../library/import-source.js';
import { themeAssetUrl, themeFontFamily, uploadThemeAsset } from './theme-assets.js';
import { useAction } from '../../lib/useAction.js';
import './theme-asset-editor.css';

export function ThemeAssetEditor({
  assets,
  onChange,
  onError,
}: {
  assets: ThemeAsset[];
  onChange: (assets: ThemeAsset[]) => void;
  onError: (error: string | null) => void;
}) {
  const [kind, setKind] = useState<ThemeAssetKind>('image');
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const addAction = useAction({ onError });
  const busy = addAction.busy;
  const [inputKey, setInputKey] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  async function copy(variable: string) {
    setNotice(null);
    try {
      await navigator.clipboard.writeText(variable);
      onError(null);
      setNotice('복사했어요');
    } catch {
      onError('복사하지 못했어요.');
    }
  }
  const validName = /^[a-z][a-z0-9-]{0,31}$/u.test(name);
  const nameInvalid = name !== '' && !validName;
  const nameField = useFormFieldIds({ invalid: nameInvalid });
  async function add() {
    if (!file || !validName || addAction.isRunning()) return;
    if (assets.some((asset) => asset.kind === kind && asset.name === name)) {
      onError('같은 종류에 같은 이름의 자료가 이미 있어요.');
      return;
    }
    if (assets.length >= MAX_THEME_ASSETS) {
      onError(`자료 파일은 테마마다 최대 ${MAX_THEME_ASSETS}개까지 넣을 수 있어요.`);
      return;
    }
    const maxBytes = kind === 'font' ? MAX_FONT_BYTES : IMAGE_INPUT_MAX_BYTES;
    if (file.size > maxBytes) {
      onError(
        appErrorUiMessage(kind === 'font' ? 'FONT_TOO_LARGE' : 'IMAGE_TOO_LARGE', { maxBytes })
      );
      return;
    }
    await addAction.run(async () => {
      const { base64 } = await readImportSource(file);
      const stored = await uploadThemeAsset(kind, base64);
      onChange([...assets, { name, kind, hash: stored.hash }]);
      setName('');
      setFile(null);
      setInputKey((key) => key + 1);
      onError(null);
    });
  }
  return (
    <section className="theme-asset-editor" aria-label={'자료 파일'}>
      <h4>{'자료 파일'}</h4>
      {!assets.length && (
        <p className="muted">{'글꼴과 이미지를 테마에 넣고 모든 CSS에서 변수로 써요.'}</p>
      )}
      {assets.length > 0 && (
        <ul>
          {assets.map((asset) => {
            const variable = `var(${themeAssetVariable(asset)})`;
            return (
              <li key={`${asset.kind}:${asset.name}`}>
                {asset.kind === 'image' ? (
                  <img src={themeAssetUrl(asset.hash)} alt="" />
                ) : (
                  <span
                    className="theme-asset-font-sample"
                    style={{ fontFamily: `"${themeFontFamily(asset.hash)}"` }}
                  >
                    {'Aa 가나다'}
                  </span>
                )}
                <code>{variable}</code>
                <IconButton
                  icon={Copy}
                  label={`${variable} 복사`}
                  onClick={() => void copy(variable)}
                />
                <IconButton
                  icon={Trash2}
                  label={`${asset.name} 자료 제거`}
                  onClick={() => onChange(assets.filter((item) => item !== asset))}
                />
              </li>
            );
          })}
        </ul>
      )}
      <div className="theme-asset-add">
        <label>
          {'종류'}
          <select
            aria-label={'종류'}
            value={kind}
            onChange={(event) => setKind(event.target.value as ThemeAssetKind)}
          >
            <option value="image">{'이미지'}</option>
            <option value="font">{'글꼴'}</option>
          </select>
        </label>
        <label>
          {'변수 이름'}
          <input
            aria-label={'변수 이름'}
            {...nameField.controlProps}
            placeholder={'영문 소문자로 시작하는 영문, 숫자, 하이픈'}
            maxLength={32}
            value={name}
            onChange={(event) => setName(event.target.value.trim())}
          />
          <FieldError id={nameField.errorId} live="polite">
            {nameInvalid
              ? '영문 소문자로 시작하는 영문 소문자, 숫자, 하이픈만 사용할 수 있어요.'
              : null}
          </FieldError>
        </label>
        <label>
          {'파일'}
          <input
            key={inputKey}
            type="file"
            aria-label={'파일'}
            accept={kind === 'font' ? '.woff2,.woff,.ttf,.otf' : 'image/*'}
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
        </label>
        <button
          type="button"
          className="secondary"
          disabled={busy || !file || !validName}
          aria-busy={busy}
          onClick={() => void add()}
        >
          <Plus size={18} aria-hidden="true" /> {'자료 추가'}
        </button>
      </div>
      <TransientNotice content={notice} />
    </section>
  );
}
