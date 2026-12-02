import type { RisuImportFinding, RisuImportFindingCode } from '../../../core/risu-import.js';
import type { RisuPresetFinding, RisuPresetFindingCode } from '../../../core/risu-preset.js';
import { formatNumber } from '../../lib/format.js';

type FindingEntry = string | ((params: Record<string, unknown>) => string);
const format = (entry: FindingEntry, params?: Record<string, unknown>) =>
  typeof entry === 'function' ? entry(params ?? {}) : entry;

export const IMPORT_FINDING_MESSAGES = {
  'asset-unavailable': '파일 밖의 이미지나 찾을 수 없는 첨부 자료는 가져오지 않아요.',
  'asset-invalid': '읽을 수 없거나 처리 범위를 넘는 이미지는 제외해요.',
  'asset-format': 'PNG, JPEG, WebP, AVIF, GIF 이외의 첨부 자료는 아직 사용할 수 없어요.',
  'asset-role':
    '감정이나 배경으로 표시된 첨부는 역할 없이 일반 이미지로 가져와요. 이름은 그대로 두지만 어떤 감정이나 배경인지는 자료에 남기지 않아요.',
  'creator-notes-truncated': '자료 설명은 앞 4000자까지 표시해요.',
  'disabled-lore': '비활성 로어는 적용하지 않아요.',
  'lore-not-activated': '@@dont_activate가 지정된 로어는 모델에 보내지 않아요.',
  'lore-inline-directive':
    '본문 중간의 `@@` 지시문은 해석하지 않고 그대로 남겨요. 원래 규칙과 다르게 동작할 수 있어요.',
  'lore-decorator-placement': (p) =>
    `로어의 \`@@${p.decorator ?? ''}\` 위치 및 삽입 지시문은 현재 컨텍스트 배치에 적용하지 않아요.`,
  'lore-decorator-activation': (p) =>
    `로어의 \`@@${p.decorator ?? ''}\` 규칙을 보존해요. 선택적 로어는 관련성 판단과 본문 모델의 조회로 제공해요.`,
  'lore-decorator-unknown': (p) =>
    `Risu가 인식하지 못하는 \`@@\` 지시문은 가져온 로어 본문에서 제외돼요. Risu 원문에는 남아요: ${p.names ?? ''}${Number(p.more ?? '') === 0 ? '' : ` 외 ${formatNumber(Number(p.more ?? ''))}개`}`,
  'native-model-calls': '스크립트에서 모델 호출로 보이는 코드를 찾았어요.',
  'native-variable-projection': '기본 변수 설정을 읽지 못해 Uimori 설정에 반영하지 못했어요.',
} satisfies Record<RisuImportFindingCode, FindingEntry>;

export function importFindingMessage(finding: RisuImportFinding): string {
  return format(
    IMPORT_FINDING_MESSAGES[finding.code],
    finding.params as Record<string, unknown> | undefined
  );
}

export const PRESET_FINDING_MESSAGES = {
  RISU_PRESET_UNSUPPORTED_BLOCK: (p) =>
    `${formatNumber(Number(p.position ?? ''))}번 블록(${p.type ?? ''})은 저장되지만 실행되지 않아요. 실행하려면 지원하는 종류의 프롬프트 블록으로 바꿔 주세요.`,
  RISU_PRESET_HOST_SETTING: (p) =>
    `Risu 내장 프롬프트 설정(${p.setting ?? ''})을 적용하지 않아요. 프리셋의 프롬프트 블록과 Uimori의 작업과 모델 설정을 사용해요.`,
  RISU_PRESET_HOST_MEMORY:
    'memory 블록에 지정한 위치와 앞뒤 문구는 적용하지 않아요. 요약과 기억을 모델에 보낼 때는 Uimori의 컨텍스트 처리 방식을 따라요.',
} satisfies Record<RisuPresetFindingCode, FindingEntry>;

export function presetFindingMessage(finding: RisuPresetFinding): string {
  return format(
    PRESET_FINDING_MESSAGES[finding.code],
    finding.params as Record<string, unknown> | undefined
  );
}
