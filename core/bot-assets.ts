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
