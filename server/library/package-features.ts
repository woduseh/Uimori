import type { FastifyInstance } from 'fastify';
import { libraryEndpoints } from '#contracts';
import { libraryOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import {
  validateContentAttachment,
  type AttachmentPackage,
  type ContentAttachment,
  type RisuContent,
} from '../../core/risu-content.js';
import {
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativeWorkContent,
  projectContentAttachmentPackage,
  type NativeWorkContent,
} from '../../core/content-model.js';
import type { PackageModuleRef } from '../../core/package-features.js';
import type { PackageImage } from '../../core/package-images.js';
import type { ChatProfile, ProfileSnapshot } from '../../core/product.js';
import type { ProductStore } from './product-store.js';
import type { Store } from '../store.js';
import { assertPackageImages } from '../illustration/package-images.js';
import { resolvePackageGraph } from '../../core/package-graph.js';

export function resolvePackageModules(
  product: ProductStore,
  roots: ContentAttachment[],
  options: { latest?: boolean; frozen?: ContentAttachment[] } = {}
): { attachments: ContentAttachment[]; packages: AttachmentPackage[] } {
  const nativeAttachments: ContentAttachment[] = [];
  const graphRoots: ContentAttachment[] = [];
  for (const root of roots) {
    if (root.role === 'bot') {
      const content = product.stored(
        'content',
        root.id,
        options.latest ? undefined : root.revision
      );
      if (isNativeWorkContent(content)) {
        nativeAttachments.push({ id: content.id, revision: content.revision, role: 'bot' });
        for (const mod of content.work.modules ?? []) {
          graphRoots.push({ ...mod, role: 'module' });
        }
        continue;
      }
    }
    graphRoots.push(root);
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
        if (isNativeWorkContent(content) || (isLegacyRisuContent(content) && !content.package)) {
          throw new HttpError(400, 'Required module is not a package');
        }
        return projectContentAttachmentPackage(content);
      },
    },
    graphRoots,
    options
  );
  return { attachments: [...nativeAttachments, ...attachments], packages };
}

export function assertContentModuleReferences(
  product: ProductStore,
  images: readonly PackageImage[] | undefined,
  modules: readonly PackageModuleRef[] | undefined,
  keptModuleIds?: ReadonlySet<string>
) {
  assertPackageImages(product, { images: images ? [...images] : [] });
  for (const module of modules ?? []) {
    const dep = keptModuleIds?.has(module.id)
      ? product.stored('content', module.id)
      : product.available('content', module.id);
    const validModule =
      isNativeModuleContent(dep) || (isLegacyRisuContent(dep) && Boolean(dep.package));
    if (!validModule) {
      throw new HttpError(400, 'Required module is not a package');
    }
  }
}

export function assertPackageReferences(
  product: ProductStore,
  pkg: AttachmentPackage | RisuContent,
  keptModuleIds?: ReadonlySet<string>
) {
  assertContentModuleReferences(product, pkg.images, pkg.modules, keptModuleIds);
}

export function resolvePackageProfile(
  product: ProductStore,
  profile: ChatProfile
): Pick<ProfileSnapshot, 'packageAttachments' | 'packages' | 'nativeWork'> {
  if (profile.packageAttachments === undefined) return {};
  let nativeWork: NativeWorkContent | undefined;
  let nativeAttachment: ContentAttachment | undefined;
  const graphRoots: ContentAttachment[] = [];
  for (const ref of profile.packageAttachments) {
    if (ref.role === 'bot') {
      const content = product.stored('content', ref.id);
      if (isNativeWorkContent(content)) {
        nativeWork = content;
        nativeAttachment = { id: content.id, revision: content.revision, role: 'bot' };
        for (const mod of content.work.modules ?? []) {
          graphRoots.push({ ...mod, role: 'module' });
        }
        continue;
      }
    }
    graphRoots.push(ref);
  }
  const resolved = resolvePackageModules(product, graphRoots, {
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
      const graphRoots: ContentAttachment[] = [];
      for (const root of roots) {
        if (root.role === 'bot') {
          const content = store.product.stored('content', root.id);
          if (isNativeWorkContent(content)) {
            nativeAttachments.push({ id: content.id, revision: content.revision, role: 'bot' });
            for (const mod of content.work.modules ?? []) {
              graphRoots.push({ ...mod, role: 'module' });
            }
            continue;
          }
        }
        graphRoots.push(root);
      }
      const resolved = resolvePackageModules(store.product, graphRoots, { latest: true });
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
