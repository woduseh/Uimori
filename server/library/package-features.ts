import type { FastifyInstance } from 'fastify';
import { libraryEndpoints } from '#contracts';
import { libraryOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { HttpError } from '../request-validation.js';
import {
  validateContentAttachment,
  type AttachmentPackage,
  type AttachmentSummary,
  type ContentAttachment,
  type RisuContent,
} from '../../core/risu-content.js';
import {
  contentExplicitTranslationGuide,
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  projectContentAttachmentPackage,
  type NativeWorkContent,
} from '../../core/content-model.js';
import {
  hasTranslationGuideContent,
  readNativeTranslationGuide,
} from '../../core/translation-guide.js';
import type { PackageModuleRef } from '../../core/package-features.js';
import type { PackageImage } from '../../core/package-images.js';
import type { ChatProfile, Content, ProfileSnapshot } from '../../core/product.js';
import type { ProductStore } from './product-store.js';
import type { Store } from '../store.js';
import { assertPackageImages } from '../illustration/package-images.js';
import { resolvePackageGraph } from '../../core/package-graph.js';

export function attachableContent(
  product: ProductStore,
  ref: Pick<ContentAttachment, 'id' | 'role'>,
  held: readonly ContentAttachment[]
): Content {
  const kept = held.some((h) => h.id === ref.id && h.role === ref.role);
  const content = product.reference(kept ? 'preserve' : 'library', 'content', ref.id);
  if (isNativeWorkContent(content)) {
    if (ref.role !== 'bot') throw new HttpError(400, 'Native work can only attach as bot');
    return content;
  }
  if (isNativePersonaContent(content)) {
    if (ref.role !== 'persona') {
      throw new HttpError(400, 'Native persona can only attach as persona');
    }
    return content;
  }
  if (isNativeModuleContent(content)) {
    if (ref.role !== 'module') {
      throw new HttpError(400, 'Native module can only attach as module');
    }
    return content;
  }
  if (!content.package) throw new HttpError(400, 'Content is not a package');
  return content;
}

export function resolvePackageModules(
  product: ProductStore,
  roots: ContentAttachment[],
  options: { latest?: boolean; frozen?: ContentAttachment[]; forSnapshot?: boolean } = {}
) {
  // One walk may encounter the same bot as a root, a revision lookup and a package.
  // Keep the bodies only for this synchronous resolution, including inside transactions.
  const loaded = new Map<string, Content>();
  const read = (id: string, revision?: number) => {
    const prior = loaded.get(id);
    if (prior && (revision === undefined || prior.revision === revision)) return prior;
    const content = options.forSnapshot
      ? product.snapshotContent(id, revision)
      : product.stored('content', id, revision);
    loaded.set(id, content);
    return content;
  };
  let nativeWork: NativeWorkContent | undefined;
  const nativeAttachments: ContentAttachment[] = [];
  const graphRoots: ContentAttachment[] = [];
  for (const root of roots) {
    if (root.role === 'bot') {
      const content = read(root.id, options.latest ? undefined : root.revision);
      if (isNativeWorkContent(content)) {
        nativeWork = content;
        nativeAttachments.push({ id: content.id, revision: content.revision, role: 'bot' });
        for (const mod of content.work.modules ?? []) graphRoots.push({ ...mod, role: 'module' });
        continue;
      }
    }
    graphRoots.push(root);
  }
  const { attachments, packages } = resolvePackageGraph(
    {
      latestRevision: (id) => read(id).revision,
      read: (ref) => {
        const content = read(ref.id, ref.revision);
        if (isNativeWorkContent(content) || (isLegacyRisuContent(content) && !content.package)) {
          throw new HttpError(400, 'Required module is not a package');
        }
        return projectContentAttachmentPackage(content);
      },
    },
    graphRoots,
    options
  );
  return {
    attachments: [...nativeAttachments, ...attachments],
    packages,
    nativeWork,
    contentById: loaded,
  };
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
  profile: ChatProfile,
  options: { forSnapshot?: boolean } = {}
): Pick<ProfileSnapshot, 'packageAttachments' | 'packages' | 'nativeWork'> {
  if (profile.packageAttachments === undefined) return {};
  const { attachments, packages, nativeWork } = resolvePackageModules(
    product,
    profile.packageAttachments,
    {
      latest: true,
      ...options,
    }
  );
  return {
    packageAttachments: attachments,
    packages,
    ...(nativeWork ? { nativeWork } : {}),
  };
}

function attachmentSummary(pkg: AttachmentPackage, content: Content): AttachmentSummary {
  const guide = pkg.nativeRisu
    ? readNativeTranslationGuide(pkg.nativeRisu)
    : contentExplicitTranslationGuide(content);
  const portrait = pkg.images?.find(
    (image) => image.id === pkg.portraitImageId && image.allowedUse !== 'inline'
  );
  const summary: AttachmentSummary = {
    id: pkg.id,
    revision: pkg.revision,
    title: pkg.title,
    description: pkg.description,
    lore: pkg.lore.map(({ id, title, loading }) => ({ id, title, loading })),
  };
  if (portrait)
    summary.coverImage = {
      url: `/api/package-image-blobs/${portrait.blobHash}`,
      title: portrait.title,
    };
  if (guide && hasTranslationGuideContent(guide)) {
    const chars = Array.from(guide.instructions.trim());
    summary.guide = {
      instructions: chars.length > 200 ? chars.slice(0, 200).join('') + '…' : chars.join(''),
      termCount: guide.terms.length,
    };
  }
  return summary;
}

function nativeWorkAttachmentSummary(content: NativeWorkContent): AttachmentSummary {
  const guide = contentExplicitTranslationGuide(content);
  const portrait = content.work.images.find(
    (image) => image.id === content.work.portraitImageId && image.allowedUse !== 'inline'
  );
  const summary: AttachmentSummary = {
    id: content.id,
    revision: content.revision,
    title: content.title,
    description: content.description,
    lore: (content.work.documents ?? [])
      .filter((doc) => !doc.visibility || doc.visibility.kind === 'public')
      .map((doc) => ({
        id: `doc:${doc.id}`,
        title: doc.title,
        loading: doc.mode === 'canon' ? 'pinned' : 'discoverable',
      })),
  };
  if (portrait) {
    summary.coverImage = {
      url: `/api/package-image-blobs/${portrait.blobHash}`,
      title: portrait.title,
    };
  }
  if (guide && hasTranslationGuideContent(guide)) {
    const chars = Array.from(guide.instructions.trim());
    summary.guide = {
      instructions: chars.length > 200 ? chars.slice(0, 200).join('') + '…' : chars.join(''),
      termCount: guide.terms.length,
    };
  }
  return summary;
}

export function packageFeatureRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    libraryEndpoints.resolvePackages,
    libraryOperations.resolvePackages,
    ({ attachments, view }) => {
      const roots = attachments.map(validateContentAttachment);
      const resolved = resolvePackageModules(store.product, roots, { latest: true });
      const packageSummaries =
        view === 'summary'
          ? [
              ...(resolved.nativeWork ? [nativeWorkAttachmentSummary(resolved.nativeWork)] : []),
              ...resolved.packages.map((pkg) =>
                attachmentSummary(pkg, resolved.contentById.get(pkg.id)!)
              ),
            ]
          : resolved.packages;
      return {
        attachments: resolved.attachments,
        packages: packageSummaries,
        required: resolved.attachments.filter(
          (ref) => !roots.some((root) => root.id === ref.id && root.role === ref.role)
        ),
      };
    }
  );
}
