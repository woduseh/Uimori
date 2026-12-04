import { illustrationEndpoints } from '#contracts';
import {
  ILLUSTRATION_PRESET_FILE_MAX_BYTES,
  type IllustrationPresetDefinition,
  parseIllustrationPresetFile,
} from '../../../core/illustration-presets.js';
import { callEndpoint } from '../../lib/api.js';
import { parseJsonInput } from '../../lib/json-input.js';
import { UiError } from '../../lib/ui-error.js';

export async function readIllustrationPresetImportFile(
  file: File
): Promise<IllustrationPresetDefinition> {
  if (file.size > ILLUSTRATION_PRESET_FILE_MAX_BYTES)
    throw new UiError('삽화 프리셋 파일은 16MiB 이하로 가져와 주세요.');
  return parseIllustrationPresetFile(
    parseJsonInput(await file.text(), 'Uimori 삽화 프리셋 v1 또는 v2 파일이 아니에요.')
  );
}

export async function inspectIllustrationPresetFromImage(
  file: File
): Promise<
  | { found: false; notice: string }
  | { found: true; model: IllustrationPresetDefinition; importNotice: string }
> {
  if (file.size > 20 * 1024 * 1024)
    throw new UiError('이미지는 20MiB 이하 파일만 메타데이터를 읽을 수 있어요.');
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new UiError('이미지 파일을 읽지 못했어요.'));
    reader.readAsDataURL(file);
  });
  const res = (await callEndpoint(illustrationEndpoints.inspectMetadata, {
    base64,
    filename: file.name,
  })) as unknown as {
    found: boolean;
    report: {
      sourceKind: string;
      generator?: string;
      inferredModel?: string;
      artistTags: string[];
      styleTags: string[];
    };
    presetDraft: IllustrationPresetDefinition | null;
  };
  if (!res.found || !res.presetDraft) {
    return {
      found: false,
      notice:
        '이 이미지에서 NovelAI, ComfyUI, A1111 생성 메타데이터를 찾지 못했어요. 원본 PNG를 사용해 주세요.',
    };
  }
  const summaryParts = [
    res.report.sourceKind === 'stealth_pngcomp' || res.report.sourceKind === 'stealth_pnginfo'
      ? `NovelAI 스텔스 알파(${res.report.sourceKind})`
      : res.report.sourceKind === 'exif_user_comment'
        ? 'EXIF UserComment'
        : 'PNG 메타데이터',
  ];
  if (res.report.inferredModel) summaryParts.push(res.report.inferredModel);
  if (res.report.artistTags.length)
    summaryParts.push(`작가 태그 ${res.report.artistTags.length}개`);
  if (res.report.styleTags.length) summaryParts.push(`화풍 태그 ${res.report.styleTags.length}개`);
  return {
    found: true,
    model: res.presetDraft,
    importNotice: `${summaryParts.join(', ')}에서 화풍 프리셋 초안을 추출했어요. 내용을 확인한 뒤 저장해 주세요.`,
  };
}
