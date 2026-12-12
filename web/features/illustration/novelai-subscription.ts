import { illustrationEndpoints } from '#contracts';
import type { NovelAIAccount } from '../../../core/novelai-settings.js';
import { callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';

export type NovelAISubscriptionResult =
  | ({ ok: true } & NovelAIAccount)
  | { ok: false; code: string };

export async function fetchNovelAiSubscription(
  signal?: AbortSignal,
  token?: string
): Promise<NovelAISubscriptionResult> {
  try {
    return (await callEndpoint(
      illustrationEndpoints.testNovelAi,
      token && token.trim() ? { token: token.trim() } : {},
      signal
    )) as unknown as NovelAISubscriptionResult;
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, code: 'NOVELAI_UNREACHABLE' };
  }
}

export function describeNovelAiAccount(account: NovelAIAccount) {
  const usage = account.usage;
  const anlas = account.anlas;
  const usagePercent =
    usage === null
      ? null
      : Number.isInteger(usage.percent)
        ? usage.percent
        : Number(usage.percent.toFixed(1));
  const usageFill = usage === null ? 0 : Math.max(0, Math.min(100, usage.percent));
  const usageTone: 'is-empty' | 'is-low' | 'is-normal' =
    usageFill <= 0 ? 'is-empty' : usageFill <= 20 ? 'is-low' : 'is-normal';
  const recoveryLabel =
    usage === null
      ? null
      : usage.percent >= 100
        ? '최대 충전 상태'
        : usage.secondsUntilNextPercent > 0
          ? `1% 회복까지 약 ${Math.max(1, Math.ceil(usage.secondsUntilNextPercent / 60))}분`
          : '회복 시간 확인 대기';
  const totalAnlas = anlas ? anlas.subscription + anlas.purchased : null;
  const subscriptionShare =
    anlas && totalAnlas && totalAnlas > 0 ? (anlas.subscription / totalAnlas) * 100 : 0;
  const purchasedShare =
    anlas && totalAnlas && totalAnlas > 0 ? (anlas.purchased / totalAnlas) * 100 : 0;
  const tierLabel = account.tier
    ? `${account.tier} 구독`
    : account.active
      ? '구독 등급 미확인'
      : '활성 구독 없음';

  return {
    usagePercent,
    usageFill,
    usageTone,
    recoveryLabel,
    totalAnlas,
    subscriptionShare,
    purchasedShare,
    tierLabel,
    totalAnlasLabel: totalAnlas !== null ? `${formatNumber(totalAnlas)} Anlas` : null,
  };
}
