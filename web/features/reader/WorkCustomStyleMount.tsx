import { memo, useMemo } from 'react';
import type { ReaderWorkPresentation } from '../../../core/native-work.js';
import { buildWorkFontFaceCss, sanitizeWorkCss } from '../../../core/package-media.js';

export const WORK_READER_SCOPE_ATTR = 'data-work-reader-stage';
export const WORK_READER_SCOPE_SELECTOR = '[data-work-reader-stage]';

export const WorkCustomStyleMount = memo(function WorkCustomStyleMount({
  workPresentation,
  workDesignEnabled = true,
  botAssetsEnabled = true,
}: {
  workPresentation?: ReaderWorkPresentation;
  workDesignEnabled?: boolean;
  botAssetsEnabled?: boolean;
}) {
  const compiledCss = useMemo(() => {
    if (!workDesignEnabled || !workPresentation) return '';
    const chunks: string[] = [];
    if (botAssetsEnabled && workPresentation.fonts?.length) {
      const fontFaces = buildWorkFontFaceCss(workPresentation.fonts);
      if (fontFaces) {
        chunks.push(fontFaces);
        chunks.push(`${WORK_READER_SCOPE_SELECTOR} { font-size-adjust: from-font; }`);
      }
    }
    if (workPresentation.css?.readerCss) {
      const scopedReader = sanitizeWorkCss(
        workPresentation.css.readerCss,
        WORK_READER_SCOPE_SELECTOR,
        { disableAssets: !botAssetsEnabled }
      );
      if (scopedReader) chunks.push(scopedReader);
    }
    return chunks.join('\n\n');
  }, [workPresentation, workDesignEnabled, botAssetsEnabled]);

  if (!compiledCss) return null;
  return <style data-uimori-work-styles="">{compiledCss}</style>;
});
