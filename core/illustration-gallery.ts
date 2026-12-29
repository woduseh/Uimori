export type IllustrationGalleryItem = {
  id: string;
  imageId: string;
  hash: string;
  position: number;
  url: string;
  width: number;
  height: number;
  mimeType: string;
  chatId: string;
  chatTitle: string;
  botId: string;
  botTitle: string;
  sourceId: string;
  cutId: string;
  cutSize: number;
  /** Other versions can be hidden by the current search or page. */
  cutImageIds?: string[];
  albumSize?: number;
  branchHeadRevision: string | null;
  sceneTitle: string;
  focus: string;
  caption: string;
  prompt: string;
  generator: string;
  presetId: string | null;
  presetTitle: string | null;
  seed: number | null;
  createdAt: string;
};

export type IllustrationGalleryFacets = {
  chats: { id: string; title: string; botId: string; count: number }[];
  bots: { id: string; title: string; count: number }[];
  generators: { id: string; count: number }[];
  presets: { id: string; title: string; count: number }[];
};

export type IllustrationGalleryResponse = {
  items: IllustrationGalleryItem[];
  total: number;
  nextCursor: string | null;
  facets: IllustrationGalleryFacets;
};
