import type { HelperReadFit } from '../helper/helper-read-fit.js';
import type { IllustrationJobInput } from '../../core/illustration.js';
import type { LegacyRisuContent } from '../../core/product.js';
import type { Json, ProviderTool } from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { readHelperModel } from '../helper/helper-resource-editing.js';
import { fields, number, text } from '../request-validation.js';
import { KNOWLEDGE_ITEM_TOKENS } from '../../core/provider.js';
import { countTextTokens } from '../../core/text-tokens.js';
import { excerptScene, ILLUSTRATION_EXCERPT_TOKENS } from '../../core/illustration.js';
import { encodeJsonPointerSegment } from '../../core/json-pointer.js';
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
      'Search bot/persona/module descriptions, lore, and prior illustrations frozen for this job (case-insensitive literal match; omit query to list fields). Read full text with illustration.sources.read.',
    inputSchema: schema(
      {
        query: {
          type: 'string',
          description: 'Literal text to find (omit to list fields).',
        },
        ...paging,
      },
      []
    ),
  },
  {
    name: 'illustration.sources.read',
    description:
      'Read frozen reference text by id and JSON Pointer path from illustration.sources.search (omit path to list fields).',
    inputSchema: schema(
      {
        id: { type: 'string', description: 'Resource or prior illustration id.' },
        path: {
          type: 'string',
          description: 'JSON Pointer path (omit to list fields).',
        },
        ...paging,
        textOffset: {
          type: 'integer',
          minimum: 0,
          description: 'UTF-16 start offset.',
        },
        textLimit: {
          type: 'integer',
          minimum: 1,
          maximum: 10000,
          description: 'Max UTF-16 chars.',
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
      } as Omit<LegacyRisuContent, 'id' | 'revision'>,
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
  const hasSources = sources.length > 0;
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
          walk(id, child, `${path}/${encodeJsonPointerSegment(key)}`);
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
  return { catalog, readable, hasSources, execute };
}
