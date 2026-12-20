import { createHash } from 'node:crypto';
import type { RisuContent } from '../../core/risu-content.js';
import { isLegacyRisuContent, type AnyNativeContent } from '../../core/content-model.js';
import type { ContentKind } from '../../core/product.js';
import type {
  ContentEditModel,
  LegacyRisuContentEditModel,
  ResourceModel,
} from '../../core/resource-editing.js';
import { projectNativeRisuPackage } from '../../server/risu/risu-native-projection.js';

export function nativeContent(
  card: Record<string, unknown> = {},
  metadata: Partial<
    Pick<RisuContent, 'id' | 'revision' | 'images' | 'portraitImageId' | 'modules'>
  > = {},
  kind: ContentKind = 'bot'
): RisuContent {
  const source = { name: 'Synthetic Risu card', description: '', creator_notes: '', ...card };
  return projectNativeRisuPackage(
    {
      version: 2,
      id: metadata.id ?? 'synthetic-risu',
      revision: metadata.revision ?? 1,
      title: String(source.name),
      description: '',
      lore: [],
      ...metadata,
      nativeRisu: {
        version: 1,
        card: source,
        assets: [],
        sourceHash: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
      },
    },
    kind
  ).pkg;
}

export function asLegacyContent<T extends { format?: unknown }>(
  content: T
): Exclude<T, { format: AnyNativeContent['format'] }> {
  if (!isLegacyRisuContent(content)) throw new Error('Expected LegacyRisuContent in test');
  return content;
}

export function nativeDraftTitle(model: ResourceModel, title: string): ContentEditModel {
  const content = asLegacyContent(model as ContentEditModel) as LegacyRisuContentEditModel;
  const pkg = nativeContent(
    { ...content.package.nativeRisu.card, name: title },
    content.package,
    content.kind
  );
  return { ...content, title: pkg.title, package: pkg };
}
