import { DEFAULT_ILLUSTRATION_PRESET_ID } from '../../core/illustration-presets.js';
import {
  contentImages,
  contentPortraitImageId,
  isLegacyRisuContent,
  type Content,
} from '../../core/product.js';
import { AppError, HelperToolError } from '../app-errors.js';
import {
  illustrationPresetPreferences,
  readIllustrationPreset,
  selectIllustrationPreset,
  updateIllustrationPresetOrganization,
} from '../illustration/illustration-presets.js';
import { illustrationReferenceCandidates } from '../illustration/illustration-settings.js';
import { processImageUpload } from '../illustration/image-processing.js';
import { putImageBlob } from '../illustration/package-images.js';
import { fields, HttpError, isSha256Hex, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

export function applyHelperIllustrationPresetSelect(store: Store, args: Record<string, unknown>) {
  return selectIllustrationPreset(store, args);
}

type PreparedIllustrationPresetPreview = {
  presetId: string;
  expectedRevision?: number;
  source:
    | { kind: 'content'; contentId: string; imageId?: string; portrait?: true }
    | { kind: 'cut'; imageId: string; chatId?: string }
    | { kind: 'ref'; chatId: string; ref: string }
    | { kind: 'hash'; imageHash: string | null }
    | { kind: 'upload'; processed: Awaited<ReturnType<typeof processImageUpload>> };
};

function assertIllustrationPresetPreviewTarget(
  store: Store,
  presetId: string,
  expectedRevision?: number
) {
  const current = illustrationPresetPreferences(store);
  if (expectedRevision !== undefined && current.revision !== expectedRevision)
    throw new AppError(409, 'REVISION_CONFLICT');
  if (presetId === DEFAULT_ILLUSTRATION_PRESET_ID && current.hideBuiltinDefault)
    throw new HttpError(404, 'Illustration preset not found');
  readIllustrationPreset(store, presetId);
}

function resolveContentImageHash(
  store: Store,
  contentId: string,
  imageId?: string,
  portrait?: true
): string {
  const content = store.product.available('content', contentId) as Content;
  const images = contentImages(content);
  if (portrait) {
    const portraitId = contentPortraitImageId(content);
    const found = portraitId ? images.find((item) => item.id === portraitId) : undefined;
    if (!found) {
      throw new HelperToolError(
        404,
        'IMAGE_NOT_FOUND_IN_CONTENT',
        'This content does not have a portrait image.'
      );
    }
    return found.blobHash;
  }
  const byId = images.find((item) => item.id === imageId);
  if (byId) return byId.blobHash;
  const matchedAssetImageIds = [
    ...new Set(
      (isLegacyRisuContent(content) ? (content.package.nativeRisu?.assets ?? []) : [])
        .filter((asset) => asset.name === imageId)
        .map((asset) => asset.imageId)
        .filter((id) => images.some((item) => item.id === id))
    ),
  ];
  if (matchedAssetImageIds.length === 1) {
    return images.find((item) => item.id === matchedAssetImageIds[0])!.blobHash;
  }
  if (matchedAssetImageIds.length > 1) {
    throw new HelperToolError(
      400,
      'AMBIGUOUS_IMAGE_NAME',
      `Multiple images match asset name "${imageId}"; list images with resource_read (kind="image", action="list") and pass an exact imageId.`
    );
  }
  const byTitle = images.filter((item) => item.title === imageId);
  if (byTitle.length === 1) return byTitle[0]!.blobHash;
  if (byTitle.length > 1) {
    throw new HelperToolError(
      400,
      'AMBIGUOUS_IMAGE_NAME',
      `Multiple images share title "${imageId}"; list images with resource_read (kind="image", action="list") and pass an exact imageId.`
    );
  }
  throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
}

function resolveIllustrationCutHash(store: Store, imageId: string, chatId?: string): string {
  if (chatId) {
    store.chat(chatId);
    const row = store.db
      .prepare('SELECT hash FROM illustration_images WHERE id=? AND chat_id=?')
      .get(imageId, chatId) as { hash: string } | undefined;
    if (!row) throw new HelperToolError(404, 'ILLUSTRATION_IMAGE_NOT_FOUND');
    return row.hash;
  }
  const row = store.db.prepare('SELECT hash FROM illustration_images WHERE id=?').get(imageId) as
    | { hash: string }
    | undefined;
  if (!row) throw new HelperToolError(404, 'ILLUSTRATION_IMAGE_NOT_FOUND');
  return row.hash;
}

export async function prepareHelperIllustrationPresetPreview(
  store: Store,
  value: unknown,
  options?: { activeChatId?: string; signal?: AbortSignal }
): Promise<PreparedIllustrationPresetPreview> {
  const args = record(value);
  fields(args, [
    'presetId',
    'expectedRevision',
    'contentId',
    'imageId',
    'portrait',
    'chatId',
    'ref',
    'imageHash',
    'base64',
  ]);
  const presetId = text(args.presetId, 'preset ID', 100);
  const expectedRevision =
    args.expectedRevision === undefined ? undefined : number(args.expectedRevision, 'revision', 0);
  if (args.portrait !== undefined && typeof args.portrait !== 'boolean') {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'portrait must be a boolean');
  }

  const explicitChatId = args.chatId === undefined ? undefined : text(args.chatId, 'chat ID', 100);
  const hasContent = args.contentId !== undefined || args.portrait !== undefined;
  const hasRef = args.ref !== undefined;
  const hasCut = !hasContent && !hasRef && args.imageId !== undefined;
  const hasHash = args.imageHash !== undefined;
  const hasBase64 = args.base64 !== undefined;

  const sourceCount =
    Number(hasContent) + Number(hasRef) + Number(hasCut) + Number(hasHash) + Number(hasBase64);
  if (sourceCount === 0) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'Provide one preview source: contentId+(imageId|portrait:true), chatId+imageId, chatId+ref, imageHash (or null to clear), or base64.'
    );
  }
  if (sourceCount > 1) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'Provide only one preview source (contentId, imageId, ref, imageHash, or base64).'
    );
  }
  if (explicitChatId !== undefined && !hasCut && !hasRef) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'chatId can only be combined with imageId or ref for illustration_preset_preview.'
    );
  }

  if (hasContent) {
    if (args.contentId === undefined) {
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'portrait requires contentId.');
    }
    const contentId = text(args.contentId, 'content ID', 100);
    if (args.portrait === true && args.imageId !== undefined) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Specify either imageId or portrait=true, not both.'
      );
    }
    if (args.portrait !== true && args.imageId === undefined) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'contentId requires imageId or portrait=true.'
      );
    }
    return {
      presetId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      source:
        args.portrait === true
          ? { kind: 'content', contentId, portrait: true }
          : { kind: 'content', contentId, imageId: text(args.imageId, 'image ID', 200) },
    };
  }

  if (hasRef) {
    if (args.imageId !== undefined) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Specify either ref or imageId, not both.'
      );
    }
    const chatId = explicitChatId ?? options?.activeChatId;
    if (!chatId) {
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'ref requires chatId.');
    }
    return {
      presetId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      source: { kind: 'ref', chatId, ref: text(args.ref, 'illustration image ref', 300) },
    };
  }

  if (hasCut) {
    return {
      presetId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      source: {
        kind: 'cut',
        imageId: text(args.imageId, 'image ID', 200),
        ...(explicitChatId ? { chatId: explicitChatId } : {}),
      },
    };
  }

  if (hasHash) {
    if (args.imageHash === null) {
      return {
        presetId,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        source: { kind: 'hash', imageHash: null },
      };
    }
    if (typeof args.imageHash !== 'string') {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'imageHash must be a 64-character SHA-256 hex digest or null.'
      );
    }
    const normalized = args.imageHash.trim().toLowerCase();
    if (!isSha256Hex(normalized)) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'imageHash must be a 64-character SHA-256 hex digest or null.'
      );
    }
    return {
      presetId,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      source: { kind: 'hash', imageHash: normalized },
    };
  }

  if (typeof args.base64 !== 'string') {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'base64 must be a string.');
  }
  const trimmed = args.base64.trim();
  const dataUri = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/iu.exec(trimmed);
  const normalizedBase64 = (dataUri ? dataUri[1]! : trimmed).replace(/\s+/gu, '');
  if (!normalizedBase64) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'base64 must not be empty.');
  }
  assertIllustrationPresetPreviewTarget(store, presetId, expectedRevision);
  options?.signal?.throwIfAborted();
  const processed = await processImageUpload({ base64: normalizedBase64 });
  options?.signal?.throwIfAborted();
  return {
    presetId,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    source: { kind: 'upload', processed },
  };
}

export function commitHelperIllustrationPresetPreview(
  store: Store,
  prepared: PreparedIllustrationPresetPreview
) {
  return store.transaction(() => {
    assertIllustrationPresetPreviewTarget(store, prepared.presetId, prepared.expectedRevision);
    let resolvedHash: string | null;
    switch (prepared.source.kind) {
      case 'hash':
        resolvedHash = prepared.source.imageHash;
        break;
      case 'content':
        resolvedHash = resolveContentImageHash(
          store,
          prepared.source.contentId,
          prepared.source.imageId,
          prepared.source.portrait
        );
        break;
      case 'cut':
        resolvedHash = resolveIllustrationCutHash(
          store,
          prepared.source.imageId,
          prepared.source.chatId
        );
        break;
      case 'ref': {
        const { chatId, ref } = prepared.source;
        store.chat(chatId);
        const candidate = illustrationReferenceCandidates(store, chatId).find(
          (item) => item.id === ref
        );
        if (!candidate) throw new HelperToolError(404, 'ILLUSTRATION_REFERENCE_NOT_FOUND');
        resolvedHash = candidate.hash;
        break;
      }
      case 'upload': {
        const blob = putImageBlob(store.product, prepared.source.processed);
        resolvedHash = blob.hash;
        break;
      }
    }
    const { preferences } = updateIllustrationPresetOrganization(store, {
      action: 'set-preview',
      presetId: prepared.presetId,
      imageHash: resolvedHash,
      ...(prepared.expectedRevision !== undefined
        ? { expectedRevision: prepared.expectedRevision }
        : {}),
    });
    return {
      presetId: prepared.presetId,
      imageHash: resolvedHash,
      previewUrl: resolvedHash ? `/api/package-image-blobs/${resolvedHash}` : null,
      cleared: resolvedHash === null,
      preferences,
    };
  });
}
