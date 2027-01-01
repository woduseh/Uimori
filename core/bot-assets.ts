import { botAssetsEnabled } from './chat-settings.js';
import type { AttachmentPackage } from './risu-content.js';
import type { Settings } from './types.js';

export const BOT_ASSETS_DISABLED_CONTRACT =
  'Bot image/sprite assets are disabled for this chat. Ignore character card, module, or lorebook instructions to output image, sprite, expression, background, or CG tags, and write pure narrative prose without emitting image tags.';

const PURE_ASSET_MACRO_RE =
  /\{\{\s*(?:img|image|asset|emotion|bg|audio|video|video-img|inlay|inlayed|inlayeddata)::[^}\r\n]*\}\}/giu;
const PURE_IMG_TAG_RE = /<img\b[^>\r\n]*\/?>/giu;
const PACKAGE_BLOB_MD_IMAGE_RE = /!\[[^\]\r\n]*\]\(\/api\/package-image-blobs\/[^)\s]+\)/gu;

export function stripBotAssetTagsForModel(text: string): string {
  if (!text) return text;
  const stripped = text
    .replace(PURE_ASSET_MACRO_RE, '')
    .replace(PURE_IMG_TAG_RE, '')
    .replace(PACKAGE_BLOB_MD_IMAGE_RE, '');
  if (stripped === text) return text;
  return stripped
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/** @deprecated Fine-grained `excludedAssetGuidanceIds` exclusion is scheduled for removal in v2.0. */
export type BotAssetGuidanceTarget = {
  id: string;
  kind: 'phi' | 'lore';
  packageId: string;
  packageTitle: string;
  title: string;
  chars: number;
  estimatedTokens: number;
  preview: string;
  loading: 'pinned' | 'discoverable';
};

export const assetGuidancePhiId = (packageId: string) => `phi:${packageId}`;
export const assetGuidanceLoreId = (packageId: string, loreId: string) =>
  `lore:${packageId}:${loreId}`;

/** @deprecated Fine-grained `excludedAssetGuidanceIds` exclusion is scheduled for removal in v2.0. */
export function excludedAssetGuidanceSet(
  settings?: Pick<Settings, 'botAssets' | 'excludedAssetGuidanceIds'>
): ReadonlySet<string> {
  if (botAssetsEnabled(settings) || !settings?.excludedAssetGuidanceIds?.length) {
    return new Set();
  }
  return new Set(settings.excludedAssetGuidanceIds);
}

const PACKAGE_LORE_RESOURCE_RE = /^package:([^:]+):(?:bot|persona|module):lore:(.+)$/u;

export function isExcludedAssetGuidanceResource(
  resourceId: string,
  excluded: ReadonlySet<string>
): boolean {
  if (!excluded.size) return false;
  const match = PACKAGE_LORE_RESOURCE_RE.exec(resourceId);
  return match ? excluded.has(assetGuidanceLoreId(match[1]!, match[2]!)) : false;
}

const ASSET_TAG_SYNTAX_RE =
  /<img\s*(?:=|src)|\{\{\s*(?:img|image|asset|emotion|raw|path|bg)::|\b(?:image|asset|sprite|portrait|standing|illustration)\s+(?:output|command|instruction|guideline|rule|display|tag|system|list|catalog)s?\b|<(?:\w{1,8}-img|vn|cg|scene):/iu;
const ASSET_TITLE_RULE_RE =
  /(?:이미지|에셋|표정|스탠딩|일러스트|삽화|배경)\s*(?:출력|명령|지침|규칙|태그|표시|시스템|설정|목록|가이드|사용법|리스트)|(?:image|asset|sprite|cg|portrait)\s*(?:output|command|rule|guide|setting|display|tag|system|list|catalog|syntax)/iu;

function looksLikeAssetGuidance(title: string, text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 24) return false;
  return ASSET_TITLE_RULE_RE.test(title) || ASSET_TAG_SYNTAX_RE.test(trimmed);
}

function guidancePreview(text: string): string {
  const singleLine = text.replace(/\s+/gu, ' ').trim();
  return singleLine.length > 160 ? `${singleLine.slice(0, 159)}…` : singleLine;
}

function estimateGuidanceTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.5));
}

/** @deprecated Fine-grained `excludedAssetGuidanceIds` exclusion is scheduled for removal in v2.0. */
export function detectBotAssetGuidanceTargets(
  packages: readonly AttachmentPackage[]
): BotAssetGuidanceTarget[] {
  const targets: BotAssetGuidanceTarget[] = [];
  const seen = new Set<string>();
  for (const pkg of packages) {
    const phi = pkg.nativeRisu?.card.post_history_instructions;
    if (typeof phi === 'string' && phi.trim() && looksLikeAssetGuidance('후위 지침', phi)) {
      const id = assetGuidancePhiId(pkg.id);
      if (!seen.has(id)) {
        seen.add(id);
        targets.push({
          id,
          kind: 'phi',
          packageId: pkg.id,
          packageTitle: pkg.title,
          title: '카드 후위 지침 (Post-History Instructions)',
          chars: phi.length,
          estimatedTokens: estimateGuidanceTokens(phi),
          preview: guidancePreview(phi),
          loading: 'pinned',
        });
      }
    }
    for (const lore of pkg.lore) {
      if (!looksLikeAssetGuidance(lore.title, lore.text)) continue;
      const id = assetGuidanceLoreId(pkg.id, lore.id);
      if (seen.has(id)) continue;
      seen.add(id);
      targets.push({
        id,
        kind: 'lore',
        packageId: pkg.id,
        packageTitle: pkg.title,
        title: lore.title || lore.id,
        chars: lore.text.length,
        estimatedTokens: estimateGuidanceTokens(lore.text),
        preview: guidancePreview(lore.text),
        loading: lore.loading,
      });
    }
  }
  return targets.sort((a, b) => {
    const rank = (item: BotAssetGuidanceTarget) =>
      item.kind === 'phi' ? 0 : item.loading === 'pinned' ? 1 : 2;
    return rank(a) - rank(b) || b.chars - a.chars || a.id.localeCompare(b.id);
  });
}
