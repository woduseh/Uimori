export type VersionMetadata = {
  title: string | null;
  subkind: string | null;
  summaryJson: string | null;
};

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
    const workObj =
      work && typeof work === 'object' && !Array.isArray(work)
        ? (work as Record<string, unknown>)
        : null;
    const images = Array.isArray(workObj?.images) ? workObj.images : [];
    const portraitId =
      typeof workObj?.portraitImageId === 'string' ? workObj.portraitImageId : null;
    const portrait = portraitId
      ? (images.find(
          (img) =>
            img && typeof img === 'object' && (img as Record<string, unknown>).id === portraitId
        ) as Record<string, unknown> | undefined)
      : undefined;
    const summary: Record<string, unknown> = {
      ...rest,
      ...(portrait
        ? {
            coverImage: {
              url: `/api/package-image-blobs/${String(portrait.blobHash)}`,
              title: portrait.title,
            },
          }
        : {}),
    };
    return { title, subkind, summaryJson: JSON.stringify(summary) };
  }
  const { package: pkg, __compactRisu: _compact, ...rest } = parsed;
  const pkgObj =
    pkg && typeof pkg === 'object' && !Array.isArray(pkg) ? (pkg as Record<string, unknown>) : null;
  const images = Array.isArray(pkgObj?.images) ? pkgObj.images : [];
  const portraitId = typeof pkgObj?.portraitImageId === 'string' ? pkgObj.portraitImageId : null;
  const portrait = portraitId
    ? (images.find(
        (img) =>
          img && typeof img === 'object' && (img as Record<string, unknown>).id === portraitId
      ) as Record<string, unknown> | undefined)
    : undefined;
  const summary: Record<string, unknown> = {
    ...rest,
    text: '',
    ...(pkgObj ? { hasPackage: true } : {}),
    ...(portrait
      ? {
          coverImage: {
            url: `/api/package-image-blobs/${String(portrait.blobHash)}`,
            title: portrait.title,
          },
        }
      : {}),
  };
  return { title, subkind, summaryJson: JSON.stringify(summary) };
}
