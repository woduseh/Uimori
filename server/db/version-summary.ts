export type VersionMetadata = {
  title: string | null;
  subkind: string | null;
  summaryJson: string | null;
};

function buildPortraitCoverImage(
  container: unknown
): { coverImage: { url: string; title: unknown } } | Record<string, never> {
  const obj =
    container && typeof container === 'object' && !Array.isArray(container)
      ? (container as Record<string, unknown>)
      : null;
  const images = Array.isArray(obj?.images) ? obj.images : [];
  const portraitId = typeof obj?.portraitImageId === 'string' ? obj.portraitImageId : null;
  const portrait = portraitId
    ? (images.find(
        (img) =>
          img && typeof img === 'object' && (img as Record<string, unknown>).id === portraitId
      ) as Record<string, unknown> | undefined)
    : undefined;
  return portrait
    ? {
        coverImage: {
          url: `/api/package-image-blobs/${String(portrait.blobHash)}`,
          title: portrait.title,
        },
      }
    : {};
}

export function buildVersionMetadata(
  kind: string,
  parsed: Record<string, unknown>
): VersionMetadata {
  const title = typeof parsed.title === 'string' ? parsed.title : null;
  const subkind =
    kind === 'content'
      ? typeof parsed.kind === 'string'
        ? parsed.kind
        : null
      : kind === 'prompt-preset'
        ? typeof parsed.role === 'string'
          ? parsed.role
          : null
        : null;
  if (kind !== 'content') return { title, subkind, summaryJson: null };
  if (parsed.format === 'native-work-v1') {
    const { work, ...rest } = parsed;
    const summary: Record<string, unknown> = {
      ...rest,
      ...buildPortraitCoverImage(work),
    };
    return { title, subkind, summaryJson: JSON.stringify(summary) };
  }
  if (parsed.format === 'native-persona-v1') {
    const { persona, ...rest } = parsed;
    const summary: Record<string, unknown> = {
      ...rest,
      ...buildPortraitCoverImage(persona),
    };
    return { title, subkind, summaryJson: JSON.stringify(summary) };
  }
  if (parsed.format === 'native-module-v1') {
    const { module, ...rest } = parsed;
    const summary: Record<string, unknown> = {
      ...rest,
      ...buildPortraitCoverImage(module),
    };
    return { title, subkind, summaryJson: JSON.stringify(summary) };
  }
  const { package: pkg, __compactRisu: _compact, ...rest } = parsed;
  const pkgObj =
    pkg && typeof pkg === 'object' && !Array.isArray(pkg) ? (pkg as Record<string, unknown>) : null;
  const summary: Record<string, unknown> = {
    ...rest,
    text: '',
    ...(pkgObj ? { hasPackage: true } : {}),
    ...buildPortraitCoverImage(pkgObj),
  };
  return { title, subkind, summaryJson: JSON.stringify(summary) };
}
