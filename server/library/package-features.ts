import type { FastifyInstance } from 'fastify';
import { libraryEndpoints } from '#contracts';
import { libraryOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import {
  validateContentAttachment,
  type RisuContent,
  type ContentAttachment,
} from '../../core/risu-content.js';
import { isNativeWorkContent, type NativeWorkContent } from '../../core/content-model.js';
import type { ChatProfile, ProfileSnapshot } from '../../core/product.js';
import type { ProductStore } from './product-store.js';
import type { Store } from '../store.js';
import { assertPackageImages } from '../illustration/package-images.js';
import { resolvePackageGraph } from '../../core/package-graph.js';

export function resolvePackageModules(
  product: ProductStore,
  roots: ContentAttachment[],
  options: { latest?: boolean; frozen?: ContentAttachment[] } = {}
): { attachments: ContentAttachment[]; packages: RisuContent[] } {
  const nativeAttachments: ContentAttachment[] = [];
  const risuRoots: ContentAttachment[] = [];
  for (const root of roots) {
    if (root.role === 'bot') {
      const content = product.stored(
        'content',
        root.id,
        options.latest ? undefined : root.revision
      );
      if (isNativeWorkContent(content)) {
        nativeAttachments.push({ id: content.id, revision: content.revision, role: 'bot' });
        continue;
      }
    }
    risuRoots.push(root);
  }
  const { attachments, packages } = resolvePackageGraph(
    {
      latestRevision: (id) => {
        const row = product.db
          .prepare("SELECT revision FROM versions WHERE kind='content' AND id=?")
          .get(id) as { revision: number } | undefined;
        if (!row) throw new HttpError(404, 'content revision not found');
        return row.revision;
      },
      read: (ref) => {
        const content = product.stored('content', ref.id, ref.revision);
        if (isNativeWorkContent(content) || !content.package)
          throw new HttpError(400, 'Required module is not a package');
        return content.package;
      },
    },
    risuRoots,
    options
  );
  return { attachments: [...nativeAttachments, ...attachments], packages };
}
export function assertPackageReferences(
  product: ProductStore,
  pkg: RisuContent,
  keptModuleIds?: ReadonlySet<string>
) {
  assertPackageImages(product, pkg);
  for (const module of pkg.modules ?? []) {
    const dep = keptModuleIds?.has(module.id)
      ? product.stored('content', module.id)
      : product.available('content', module.id);
    if (isNativeWorkContent(dep) || !dep.package)
      throw new HttpError(400, 'Required module is not a package');
  }
}
export function resolvePackageProfile(
  product: ProductStore,
  profile: ChatProfile
): Pick<ProfileSnapshot, 'packageAttachments' | 'packages' | 'nativeWork'> {
  if (profile.packageAttachments === undefined) return {};
  let nativeWork: NativeWorkContent | undefined;
  let nativeAttachment: ContentAttachment | undefined;
  const risuRoots: ContentAttachment[] = [];
  for (const ref of profile.packageAttachments) {
    if (ref.role === 'bot') {
      const content = product.stored('content', ref.id);
      if (isNativeWorkContent(content)) {
        nativeWork = content;
        nativeAttachment = { id: content.id, revision: content.revision, role: 'bot' };
        continue;
      }
    }
    risuRoots.push(ref);
  }
  const resolved = resolvePackageModules(product, risuRoots, {
    latest: true,
  });
  return {
    packageAttachments: [...(nativeAttachment ? [nativeAttachment] : []), ...resolved.attachments],
    packages: resolved.packages,
    ...(nativeWork ? { nativeWork } : {}),
  };
}
export function packageFeatureRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    libraryEndpoints.resolvePackages,
    libraryOperations.resolvePackages,
    ({ attachments }) => {
      const roots = attachments.map(validateContentAttachment);
      const nativeAttachments: ContentAttachment[] = [];
      const risuRoots: ContentAttachment[] = [];
      for (const root of roots) {
        if (root.role === 'bot') {
          const content = store.product.stored('content', root.id);
          if (isNativeWorkContent(content)) {
            nativeAttachments.push({ id: content.id, revision: content.revision, role: 'bot' });
            continue;
          }
        }
        risuRoots.push(root);
      }
      const resolved = resolvePackageModules(store.product, risuRoots, { latest: true });
      const allAttachments = [...nativeAttachments, ...resolved.attachments];
      return {
        attachments: allAttachments,
        packages: resolved.packages,
        required: resolved.attachments.filter(
          (ref) => !roots.some((root) => root.id === ref.id && root.role === ref.role)
        ),
      };
    }
  );
}
