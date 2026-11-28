import type { HelperReadFit } from '../helper/helper-read-fit.js';
import type { IllustrationJobInput } from '../../core/illustration.js';
import type { Content } from '../../core/product.js';
import type { Json, ProviderTool } from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { readHelperModel } from '../helper/helper-resource-editing.js';
import { fields, number, text } from '../request-validation.js';
import { KNOWLEDGE_ITEM_TOKENS } from '../../core/provider.js';
import { countTextTokens } from '../../core/text-tokens.js';
import { excerptScene, ILLUSTRATION_EXCERPT_TOKENS } from '../../core/illustration.js';
import { nativeRisuLore, nativeRisuSources } from '../../core/risu-native.js';

const paging = {
  offset: { type: 'integer', minimum: 0 },
  limit: { type: 'integer', minimum: 1, maximum: 50 },
};
const schema = (properties: Record<string, Json>, required: string[]): Json => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export const ILLUSTRATION_RESEARCH_TOOLS: ProviderTool[] = [
  {
    name: 'illustration.sources.search',
    description:
      'Search the reference material frozen for this illustration: the descriptions and lore of the attached bot, persona and modules, and the captions and prompts of earlier illustrations. Use it to check how a character, outfit or place is described before writing the prompt. The search is a case-insensitive literal match that returns the field path and a short excerpt; omit query to list the available text fields. Read a full passage with illustration.sources.read.',
    inputSchema: schema(
      {
        query: {
          type: 'string',
          description: 'Literal text to find. Omit to list the text fields.',
        },
        ...paging,
      },
      []
    ),
  },
  {
    name: 'illustration.sources.read',
    description:
      'Read a passage of the frozen reference material by the id and path that illustration.sources.search returned. Without path it lists the fields of that resource or earlier illustration. Long strings page with textOffset and textLimit, field lists with offset and limit. The data is the version reserved for this illustration, not later edits.',
    inputSchema: schema(
      {
        id: { type: 'string', description: 'Catalog id of the resource or earlier illustration.' },
        path: {
          type: 'string',
          description: 'Exact JSON Pointer of the field. Omit to list fields.',
        },
        ...paging,
        textOffset: {
          type: 'integer',
          minimum: 0,
          description: 'Start position inside a long string, in UTF-16 code units.',
        },
        textLimit: {
          type: 'integer',
          minimum: 1,
          maximum: 10000,
          description: 'Maximum string length to return, in UTF-16 code units.',
        },
      },
      ['id']
    ),
  },
];

export function illustrationResearch(
  snapshot: RunSnapshot,
  input: IllustrationJobInput,
  fits?: HelperReadFit
) {
  const attachments = input.research?.attachments ?? snapshot.profile?.packageAttachments ?? [];
  const documents = (input.research?.packages ?? snapshot.profile?.packages ?? [])
    .filter((item) =>
      attachments.some((ref) => ref.id === item.id && ref.revision === item.revision)
    )
    .map((item, index) => ({
      id: `resource:${index}`,
      revision: item.revision,
      title: item.title,
      role: attachments.find((ref) => ref.id === item.id && ref.revision === item.revision)!.role,
      model: {
        kind: 'bot',
        title: item.title,
        description: item.description,
        text: item.body ?? '',
        loading: 'pinned',
        relatedIds: [],
        package: item,
      } as Omit<Content, 'id' | 'revision'>,
    }));
  const prior = (input.research?.prior ?? []).map((item) => ({
    id: `illustration:${item.id}`,
    revision: null,
    title: item.caption,
    role: 'prior-illustration',
    model: item,
  }));
  const deliveredBodies = new Set(
    (['bot', 'persona'] as const).flatMap((role) => {
      const ref = attachments.find((item) => item.role === role);
      const body = documents.find(
        (item) => item.model.package.id === ref?.id && item.model.package.revision === ref?.revision
      )?.model.text;
      return body && excerptScene(body, ILLUSTRATION_EXCERPT_TOKENS[role]) === body ? [body] : [];
    })
  );
  const sources = documents.map(({ id, revision, title, role, model }) => {
    const native = model.package.nativeRisu;
    const card = native?.card as Record<string, unknown> | undefined;
    const texts = [
      ['/package/nativeRisu/card/description', card?.description],
      ['/text', model.text],
      ['/description', model.description],
    ].flatMap(([path, text]) =>
      typeof text === 'string' && text.trim() && !deliveredBodies.has(text)
        ? [{ path: path as string, text }]
        : []
    );
    const unique = texts.filter(
      (item, index) => texts.findIndex((other) => other.text === item.text) === index
    );
    const appearance = unique.filter((item) => item.path !== '/description');
    const inline =
      (role === 'bot' || role === 'persona') &&
      countTextTokens(appearance.map((item) => item.text).join('\n')) <= KNOWLEDGE_ITEM_TOKENS;
    const lore = native ? nativeRisuLore(native).length : 0;
    return {
      id,
      revision,
      title,
      role,
      fields: [
        ...unique.map((item) =>
          inline && item.path !== '/description'
            ? item
            : { path: item.path, length: item.text.length }
        ),
        ...(native && lore
          ? [{ path: `/package/nativeRisu${nativeRisuSources(native).lore.path}`, entries: lore }]
          : []),
      ],
    };
  });
  const readable =
    prior.length > 0 || sources.some((item) => item.fields.some((field) => !('text' in field)));
  const catalog = (reads: boolean): Json[] => [
    ...sources.flatMap((item) => {
      const fields = reads ? item.fields : item.fields.filter((field) => 'text' in field);
      return fields.length ? [{ ...item, fields }] : [];
    }),
    ...(reads ? prior.map(({ id, revision, title, role }) => ({ id, revision, title, role })) : []),
  ];
  const execute = (name: string, args: Record<string, Json>): Json => {
    if (name === 'illustration.sources.read') {
      fields(args, ['id', 'path', 'offset', 'limit', 'textOffset', 'textLimit']);
      const id = text(args.id, 'source ID', 200);
      const document = [...documents, ...prior].find((entry) => entry.id === id);
      if (!document) throw new Error('Unknown frozen illustration source');
      return readHelperModel(
        document.role === 'prior-illustration' ? 'prompt-workspace' : 'content',
        id,
        document.revision,
        document.title,
        document.model as Parameters<typeof readHelperModel>[4],
        args,
        'frozen-illustration-source',
        fits
      ) as Json;
    }
    if (name !== 'illustration.sources.search')
      throw new Error('Read-only illustration tool required');
    fields(args, ['query', 'offset', 'limit']);
    const query = text(
      args.query === undefined ? '' : args.query,
      'query',
      10000,
      true
    ).toLocaleLowerCase();
    const offset = args.offset === undefined ? 0 : number(args.offset, 'offset', 0);
    const limit = args.limit === undefined ? 20 : number(args.limit, 'limit', 1, 50);
    const matches: Json[] = [];
    const walk = (id: string, value: unknown, path: string) => {
      if (typeof value === 'string') {
        const index = value.toLocaleLowerCase().indexOf(query);
        if (index < 0) return;
        const start = Math.max(0, index - 100);
        matches.push({
          id,
          path,
          length: value.length,
          textOffset: start,
          excerpt: value.slice(start, start + 400),
        });
      } else if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value))
          walk(id, child, `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`);
      }
    };
    for (const document of documents) {
      walk(document.id, document.model.package.nativeRisu, '/package/nativeRisu');
      walk(document.id, document.model.text, '/text');
      walk(document.id, document.model.description, '/description');
    }
    for (const document of prior) walk(document.id, document.model, '');
    return {
      matches: matches.slice(offset, offset + limit),
      total: matches.length,
      nextOffset: offset + limit < matches.length ? offset + limit : null,
    };
  };
  return { catalog, readable, execute };
}
