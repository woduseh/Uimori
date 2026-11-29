import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { registerRawRoute } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import {
  validateContentAttachment,
  type RisuContent,
  type ContentAttachment,
} from '../../core/risu-content.js';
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
        const pkg = product.stored('content', ref.id, ref.revision).package;
        if (!pkg) throw new HttpError(400, 'Required module is not a package');
        return pkg;
      },
    },
    roots,
    options
  );
  return { attachments, packages };
}
export function assertPackageReferences(product: ProductStore, pkg: RisuContent) {
  assertPackageImages(product, pkg);
  for (const module of pkg.modules ?? [])
    if (!product.stored('content', module.id).package)
      throw new HttpError(400, 'Required module is not a package');
}
export function resolvePackageProfile(
  product: ProductStore,
  profile: ChatProfile
): Pick<ProfileSnapshot, 'packageAttachments' | 'packages'> {
  const resolved = resolvePackageModules(product, profile.packageAttachments ?? [], {
    latest: true,
  });
  return profile.packageAttachments !== undefined
    ? { packageAttachments: resolved.attachments, packages: resolved.packages }
    : {};
}
export function packageFeatureRoutes(app: FastifyInstance, store: Store) {
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/packages/resolve',
      cache: 'no-store-refusals',
      input: z.strictObject({ attachments: z.array(z.unknown()).max(100) }),
    },
    ({ attachments }) => {
      const roots = attachments.map(validateContentAttachment),
        resolved = resolvePackageModules(store.product, roots, { latest: true });
      return {
        ...resolved,
        required: resolved.attachments.filter(
          (ref) => !roots.some((root) => root.id === ref.id && root.role === ref.role)
        ),
      };
    }
  );
}
