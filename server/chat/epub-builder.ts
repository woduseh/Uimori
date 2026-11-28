import { randomUUID } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';
import { escapeHtml, type ManuscriptBookInput } from '../../core/manuscript-export.js';

type ZipEntryInput = {
  name: string;
  data: Buffer;
  store?: boolean;
};

function buildZipBuffer(entries: readonly ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const checksum = crc32(uncompressed) >>> 0;
    const useStore = entry.store === true;
    const compressed = useStore ? uncompressed : deflateRawSync(uncompressed, { level: 6 });
    const method = useStore ? 0 : 8;

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBytes.copy(localHeader, 30);

    localParts.push(localHeader, compressed);

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBytes.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function imageExtension(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/jpeg') return 'jpg';
  return 'webp';
}

export function buildEpubBuffer(input: ManuscriptBookInput): Buffer {
  const bookId = `urn:uuid:${randomUUID()}`;
  const modified = `${input.exportedAt.replace(/\.\d{3}Z$/u, 'Z')}`;
  const safeTitle = escapeHtml(input.title || '원고');

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

  const stylesCss = `body {
  font-family: "Noto Serif KR", Georgia, serif;
  line-height: 1.85;
  margin: 1.2em;
}
h1, h2 {
  line-height: 1.35;
  margin-bottom: 0.8em;
}
p {
  margin: 0 0 1em;
  text-indent: 0;
}
figure {
  margin: 1em 0 1.4em;
  text-align: center;
}
figure img {
  max-width: 100%;
  height: auto;
}
figcaption {
  font-size: 0.85em;
  color: #666;
  margin-top: 0.4em;
}
.story-ui-card {
  margin: 1em 0;
  padding: 0.75em 1em;
  border-left: 3px solid #8b5a2b;
  background: #f5f2eb;
  font-size: 0.9em;
}
`;

  const manifestItems: string[] = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="css" href="styles.css" media-type="text/css"/>',
  ];
  const spineItems: string[] = [];
  const navEntries: string[] = [];
  const entries: ZipEntryInput[] = [
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'utf8'), store: true },
    { name: 'META-INF/container.xml', data: Buffer.from(containerXml, 'utf8') },
    { name: 'OEBPS/styles.css', data: Buffer.from(stylesCss, 'utf8') },
  ];

  let imageCounter = 0;

  input.scenes.forEach((scene, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const chapterFile = `chapter-${num}.xhtml`;
    const chapterId = `ch-${num}`;
    manifestItems.push(
      `<item id="${chapterId}" href="${chapterFile}" media-type="application/xhtml+xml"/>`
    );
    spineItems.push(`<itemref idref="${chapterId}"/>`);
    navEntries.push(`<li><a href="${chapterFile}">${escapeHtml(scene.heading)}</a></li>`);

    const figures: string[] = [];
    for (const ill of scene.illustrations) {
      imageCounter++;
      const ext = imageExtension(ill.mime);
      const mime = /^image\/[a-z0-9.+-]+$/iu.test(ill.mime) ? ill.mime : 'image/webp';
      const imgId = `img-${String(imageCounter).padStart(3, '0')}`;
      const imgHref = `images/${imgId}.${ext}`;
      manifestItems.push(`<item id="${imgId}" href="${imgHref}" media-type="${mime}"/>`);
      entries.push({
        name: `OEBPS/${imgHref}`,
        data: Buffer.from(ill.base64, 'base64'),
        store: true,
      });
      const alt = escapeHtml(ill.title || `${scene.heading} 삽화`);
      figures.push(
        `<figure><img src="${imgHref}" alt="${alt}"/>${
          ill.title ? `<figcaption>${escapeHtml(ill.title)}</figcaption>` : ''
        }</figure>`
      );
    }

    const paragraphs = scene.paragraphs
      .map((p) => `<p>${escapeHtml(p).replaceAll('\n', '<br/>')}</p>`)
      .join('\n    ');
    const cards = scene.storyUiCards
      .map((card) => `<aside class="story-ui-card"><p>${escapeHtml(card)}</p></aside>`)
      .join('\n    ');

    const chapterXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="ko" xml:lang="ko">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeHtml(scene.heading)}</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
  <section>
    <h2>${escapeHtml(scene.heading)}</h2>
    ${figures.join('\n    ')}
    ${paragraphs}
    ${cards}
  </section>
</body>
</html>
`;
    entries.push({ name: `OEBPS/${chapterFile}`, data: Buffer.from(chapterXhtml, 'utf8') });
  });

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="ko" xml:lang="ko">
<head>
  <meta charset="UTF-8"/>
  <title>${safeTitle} — 목차</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>${safeTitle}</h1>
    <ol>
      ${navEntries.join('\n      ')}
    </ol>
  </nav>
</body>
</html>
`;

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="ko">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">${bookId}</dc:identifier>
    <dc:title>${safeTitle}</dc:title>
    <dc:language>ko</dc:language>
    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    ${manifestItems.join('\n    ')}
  </manifest>
  <spine>
    ${spineItems.join('\n    ')}
  </spine>
</package>
`;

  entries.push({ name: 'OEBPS/nav.xhtml', data: Buffer.from(navXhtml, 'utf8') });
  entries.push({ name: 'OEBPS/content.opf', data: Buffer.from(contentOpf, 'utf8') });

  return buildZipBuffer(entries);
}
