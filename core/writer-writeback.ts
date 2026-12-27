import { EPISTEMIC_HOLDER_STATES, type EpistemicHolderState } from './narrative-entities.js';
import { FACT_TYPES, type FactType } from './narrative-ledger-validation.js';
import type { Json } from './transport.js';

export const STORY_WRITEBACK_GUIDANCE =
  'Use the optional story.submit writeback only for lasting changes established in this scene. Use slugs or names for references.';

export const STREAM_WRITEBACK_GUIDANCE =
  'Only for lasting changes established in this scene, append one trailing <narrative_writeback>{...}</narrative_writeback> JSON block after the prose. Omit unchanged fields.';

export type WriterFactWriteback = {
  op: 'assert' | 'supersede' | 'retract';
  claimId?: string;
  factType: FactType;
  textMd?: string;
  subject?: string;
  entities?: string[];
  location?: string;
  visibility?: 'public' | 'known-by';
  knownBy?: string[];
};

export type WriterEpistemicWriteback = {
  secret: string;
  holder: string;
  state: EpistemicHolderState;
  perceivedMd?: string;
};

export type WriterThreadWriteback = {
  op: 'open' | 'update' | 'resolve' | 'retract';
  claimId?: string;
  title?: string;
  summaryMd?: string;
  resolutionMd?: string;
  entities?: string[];
  visibility?: 'public' | 'known-by';
  knownBy?: string[];
};

export type WriterOutfitWriteback = {
  entity: string;
  outfit: string;
};

export type WriterAppendStateWriteback = {
  key: string;
  item: Json;
  maxLength?: number;
  dedupeBy?: string;
};

export type WriterSceneStateWriteback = {
  location?: string;
  outfits?: WriterOutfitWriteback[];
  bgm?: string | null;
  workControls?: Record<string, string | number | boolean | null>;
  workState?: Record<string, Json>;
  appendState?: WriterAppendStateWriteback[];
};

export type WriterWritebackSubmission = {
  facts?: WriterFactWriteback[];
  epistemics?: WriterEpistemicWriteback[];
  threads?: WriterThreadWriteback[];
  sceneState?: WriterSceneStateWriteback;
};

export const WRITER_WRITEBACK_LIMITS = {
  maxFacts: 64,
  maxEpistemics: 48,
  maxThreads: 32,
  maxEntitiesPerItem: 64,
  maxOutfits: 64,
  maxControls: 64,
  maxStateEntries: 64,
  maxAppendEntries: 64,
  maxTextMdChars: 8_000,
  maxControlValueChars: 1_000,
  maxStateJsonChars: 32_000,
  maxAppendItemJsonChars: 32_000,
  maxAppendArrayLength: 5_000,
} as const;

export const WRITER_WRITEBACK_SCHEMA = {
  type: 'object',
  description:
    'Optional structured narrative ledger & scene state updates established in this scene. Applied atomically on the cached turn context without an extra extraction pass.',
  properties: {
    facts: {
      type: 'array',
      maxItems: WRITER_WRITEBACK_LIMITS.maxFacts,
      description: 'New, updated, or retracted lasting story facts from this scene.',
      items: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: ['assert', 'supersede', 'retract'],
            description: 'Defaults to assert.',
          },
          claimId: {
            type: 'string',
            maxLength: 100,
            description: 'Optional stable claim key (e.g. fact.harbor_key) for future updates.',
          },
          factType: {
            type: 'string',
            enum: [...FACT_TYPES],
            description: 'Category of the fact (defaults to event).',
          },
          textMd: {
            type: 'string',
            maxLength: WRITER_WRITEBACK_LIMITS.maxTextMdChars,
            description: 'Concise factual statement.',
          },
          subject: {
            type: 'string',
            maxLength: 120,
            description: 'Primary entity slug, name, or ID.',
          },
          entities: {
            type: 'array',
            maxItems: WRITER_WRITEBACK_LIMITS.maxEntitiesPerItem,
            items: { type: 'string', maxLength: 120 },
            description: 'Involved entity slugs, names, or IDs.',
          },
          location: {
            type: 'string',
            maxLength: 120,
            description: 'Location entity slug, name, or ID.',
          },
          visibility: {
            type: 'string',
            enum: ['public', 'known-by'],
            description: 'Visibility scope (use known-by with knownBy for private scenes/facts).',
          },
          knownBy: {
            type: 'array',
            maxItems: WRITER_WRITEBACK_LIMITS.maxEntitiesPerItem,
            items: { type: 'string', maxLength: 120 },
            description: 'Entity slugs, names, or IDs aware of a known-by fact.',
          },
        },
        additionalProperties: false,
      },
    },
    epistemics: {
      type: 'array',
      maxItems: WRITER_WRITEBACK_LIMITS.maxEpistemics,
      description: 'Character knowledge/belief transitions for authored secrets/epistemics.',
      items: {
        type: 'object',
        properties: {
          secret: {
            type: 'string',
            maxLength: 120,
            description: 'Epistemic/secret slug, title, or ID.',
          },
          holder: {
            type: 'string',
            maxLength: 120,
            description: 'Character entity slug, name, or ID whose awareness changed.',
          },
          state: {
            type: 'string',
            enum: [...EPISTEMIC_HOLDER_STATES],
          },
          perceivedMd: {
            type: 'string',
            maxLength: WRITER_WRITEBACK_LIMITS.maxTextMdChars,
            description: 'Optional note on what the holder now knows, believes, or suspects.',
          },
        },
        required: ['secret', 'holder', 'state'],
        additionalProperties: false,
      },
    },
    threads: {
      type: 'array',
      maxItems: WRITER_WRITEBACK_LIMITS.maxThreads,
      description: 'Opened, updated, resolved, or retracted narrative plot threads.',
      items: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: ['open', 'update', 'resolve', 'retract'],
            description: 'Defaults to open.',
          },
          claimId: {
            type: 'string',
            maxLength: 100,
            description: 'Stable thread key (e.g. thread.missing_seal).',
          },
          title: {
            type: 'string',
            maxLength: 200,
          },
          summaryMd: {
            type: 'string',
            maxLength: WRITER_WRITEBACK_LIMITS.maxTextMdChars,
          },
          resolutionMd: {
            type: 'string',
            maxLength: WRITER_WRITEBACK_LIMITS.maxTextMdChars,
          },
          entities: {
            type: 'array',
            maxItems: WRITER_WRITEBACK_LIMITS.maxEntitiesPerItem,
            items: { type: 'string', maxLength: 120 },
          },
          visibility: {
            type: 'string',
            enum: ['public', 'known-by'],
          },
          knownBy: {
            type: 'array',
            maxItems: WRITER_WRITEBACK_LIMITS.maxEntitiesPerItem,
            items: { type: 'string', maxLength: 120 },
          },
        },
        additionalProperties: false,
      },
    },
    sceneState: {
      type: 'object',
      description: 'Active scene staging & work state updates at the end of this scene.',
      properties: {
        location: {
          type: 'string',
          maxLength: 120,
          description: 'New active location entity slug, name, or ID.',
        },
        outfits: {
          type: 'array',
          maxItems: WRITER_WRITEBACK_LIMITS.maxOutfits,
          description: 'Active outfit changes for characters in this scene.',
          items: {
            type: 'object',
            properties: {
              entity: { type: 'string', maxLength: 120 },
              outfit: { type: 'string', maxLength: 120 },
            },
            required: ['entity', 'outfit'],
            additionalProperties: false,
          },
        },
        bgm: {
          type: 'string',
          maxLength: 120,
          description: 'Active BGM theme or track ID (or empty string to stop).',
        },
        controls: {
          type: 'array',
          maxItems: WRITER_WRITEBACK_LIMITS.maxControls,
          description: 'Updates to declared workControls fields ({ key, value }).',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', maxLength: 100 },
              value: {
                type: 'string',
                maxLength: WRITER_WRITEBACK_LIMITS.maxControlValueChars,
              },
            },
            required: ['key', 'value'],
            additionalProperties: false,
          },
        },
        state: {
          type: 'array',
          maxItems: WRITER_WRITEBACK_LIMITS.maxStateEntries,
          description: 'Updates to branch-scoped workState keys ({ key, valueJson }).',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', maxLength: 100 },
              valueJson: {
                type: 'string',
                maxLength: WRITER_WRITEBACK_LIMITS.maxStateJsonChars,
                description: 'JSON-encoded value (string, number, boolean, array, or object).',
              },
            },
            required: ['key', 'valueJson'],
            additionalProperties: false,
          },
        },
        appendState: {
          type: 'array',
          maxItems: WRITER_WRITEBACK_LIMITS.maxAppendEntries,
          description:
            'Append items to branch-scoped array workState keys (e.g. SNS feeds, messages, achievements, diaries).',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', maxLength: 100 },
              itemJson: {
                type: 'string',
                maxLength: WRITER_WRITEBACK_LIMITS.maxAppendItemJsonChars,
                description: 'JSON-encoded array item to append.',
              },
              maxLength: {
                type: 'integer',
                minimum: 1,
                maximum: WRITER_WRITEBACK_LIMITS.maxAppendArrayLength,
              },
              dedupeBy: {
                type: 'string',
                maxLength: 100,
                description: 'Optional object field name (or "$value") for deduplication.',
              },
            },
            required: ['key', 'itemJson'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
} satisfies Json;

const { sceneState, ...ledgerFields } = WRITER_WRITEBACK_SCHEMA.properties;
export type WriterSceneField = keyof typeof sceneState.properties;
const SCENE_HINTS: Record<WriterSceneField, string> = {
  location: 'location?',
  outfits: 'outfits?:[{entity,outfit}]',
  bgm: 'bgm?',
  controls: 'controls?:[{key,value}]',
  state: 'state?:[{key,valueJson}]',
  appendState: 'appendState?:[{key,itemJson,maxLength?,dedupeBy?}]',
};
const LEDGER_HINT =
  'Use slugs or names. facts:[{op?:"assert"|"supersede"|"retract",claimId?,factType?,textMd,subject?,entities?,location?,visibility?:"public"|"known-by",knownBy?}], epistemics:[{secret,holder,state:"knows"|"believes"|"suspects"|"unaware",perceivedMd?}], threads:[{op?:"open"|"update"|"resolve"|"retract",claimId?,title?,summaryMd?,resolutionMd?,entities?,visibility?,knownBy?}]';

// Keep the stream example and structured submission schema on exactly the same fields.
export function writerWritebackContract(ledger: boolean, fields: readonly WriterSceneField[]) {
  if (!ledger && !fields.length) return undefined;
  const properties: Record<string, Json> = ledger ? { ...ledgerFields } : {};
  const keys = ledger ? [LEDGER_HINT] : [];
  if (fields.length) {
    properties.sceneState = {
      ...sceneState,
      properties: Object.fromEntries(fields.map((key) => [key, sceneState.properties[key]])),
    };
    keys.push('sceneState:{' + fields.map((key) => SCENE_HINTS[key]).join(',') + '}');
  }
  const schema: Json = { ...WRITER_WRITEBACK_SCHEMA, properties };
  return { schema, stream: STREAM_WRITEBACK_GUIDANCE + ' ' + keys.join(', ') + '.' };
}

function cleanStr(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function cleanStrList(value: unknown, maxItems: number, maxLen = 120): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    const cleaned = cleanStr(item, maxLen);
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
  }
  return out.length > 0 ? out : undefined;
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isJsonValue(value: unknown, depth = 0): value is Json {
  if (depth > 12) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((v) => isJsonValue(v, depth + 1));
  if (isPlainObj(value)) return Object.values(value).every((v) => isJsonValue(v, depth + 1));
  return false;
}

/**
 * Tolerantly parses optional `writeback` from `story.submit`.
 * Malformed individual entries are dropped and counted rather than failing prose submission.
 */
export function parseWriterWritebackArg(raw: unknown): {
  submission: WriterWritebackSubmission | undefined;
  droppedCount: number;
} {
  if (raw === undefined || raw === null) return { submission: undefined, droppedCount: 0 };
  if (!isPlainObj(raw)) return { submission: undefined, droppedCount: 1 };

  let droppedCount = 0;
  const facts: WriterFactWriteback[] = [];
  if (raw.facts !== undefined) {
    if (!Array.isArray(raw.facts)) {
      droppedCount++;
    } else {
      for (const item of raw.facts.slice(0, WRITER_WRITEBACK_LIMITS.maxFacts)) {
        if (!isPlainObj(item)) {
          droppedCount++;
          continue;
        }
        const opRaw = cleanStr(item.op, 20) ?? 'assert';
        if (opRaw !== 'assert' && opRaw !== 'supersede' && opRaw !== 'retract') {
          droppedCount++;
          continue;
        }
        const claimId = cleanStr(item.claimId ?? item.id, 100);
        const textMd = cleanStr(item.textMd ?? item.text, WRITER_WRITEBACK_LIMITS.maxTextMdChars);
        if (opRaw === 'retract' && !claimId) {
          droppedCount++;
          continue;
        }
        if ((opRaw === 'assert' || opRaw === 'supersede') && !textMd) {
          droppedCount++;
          continue;
        }
        const factTypeRaw = cleanStr(item.factType, 40) ?? 'event';
        const factType: FactType = (FACT_TYPES as readonly string[]).includes(factTypeRaw)
          ? (factTypeRaw as FactType)
          : 'event';
        const visRaw = cleanStr(item.visibility, 20);
        const visibility =
          visRaw === 'known-by' ? 'known-by' : visRaw === 'public' ? 'public' : undefined;
        const knownBy = cleanStrList(item.knownBy, WRITER_WRITEBACK_LIMITS.maxEntitiesPerItem);
        if (visibility === 'known-by' && (!knownBy || knownBy.length === 0)) {
          droppedCount++;
          continue;
        }
        const subject = cleanStr(item.subject, 120);
        const entities = cleanStrList(item.entities, WRITER_WRITEBACK_LIMITS.maxEntitiesPerItem);
        const location = cleanStr(item.location, 120);
        facts.push({
          op: opRaw,
          ...(claimId ? { claimId } : {}),
          factType,
          ...(textMd ? { textMd } : {}),
          ...(subject ? { subject } : {}),
          ...(entities ? { entities } : {}),
          ...(location ? { location } : {}),
          ...(visibility ? { visibility } : {}),
          ...(knownBy ? { knownBy } : {}),
        });
      }
    }
  }

  const epistemics: WriterEpistemicWriteback[] = [];
  if (raw.epistemics !== undefined) {
    if (!Array.isArray(raw.epistemics)) {
      droppedCount++;
    } else {
      for (const item of raw.epistemics.slice(0, WRITER_WRITEBACK_LIMITS.maxEpistemics)) {
        if (!isPlainObj(item)) {
          droppedCount++;
          continue;
        }
        const secret = cleanStr(item.secret ?? item.epistemic ?? item.epistemicId, 120);
        const holder = cleanStr(item.holder ?? item.character ?? item.entity, 120);
        const rawStateStr = cleanStr(item.state, 20);
        const stateRaw = rawStateStr === 'misbelieves' ? 'believes' : rawStateStr;
        if (
          !secret ||
          !holder ||
          !stateRaw ||
          !(EPISTEMIC_HOLDER_STATES as readonly string[]).includes(stateRaw)
        ) {
          droppedCount++;
          continue;
        }
        const perceivedMd = cleanStr(
          item.perceivedMd ?? item.perceived ?? item.note,
          WRITER_WRITEBACK_LIMITS.maxTextMdChars
        );
        epistemics.push({
          secret,
          holder,
          state: stateRaw as EpistemicHolderState,
          ...(perceivedMd ? { perceivedMd } : {}),
        });
      }
    }
  }

  const threads: WriterThreadWriteback[] = [];
  if (raw.threads !== undefined) {
    if (!Array.isArray(raw.threads)) {
      droppedCount++;
    } else {
      for (const item of raw.threads.slice(0, WRITER_WRITEBACK_LIMITS.maxThreads)) {
        if (!isPlainObj(item)) {
          droppedCount++;
          continue;
        }
        const opRaw = cleanStr(item.op, 20) ?? 'open';
        if (opRaw !== 'open' && opRaw !== 'update' && opRaw !== 'resolve' && opRaw !== 'retract') {
          droppedCount++;
          continue;
        }
        const claimId = cleanStr(item.claimId ?? item.id, 100);
        const title = cleanStr(item.title, 200);
        const summaryMd = cleanStr(
          item.summaryMd ?? item.summary ?? item.textMd ?? item.text,
          WRITER_WRITEBACK_LIMITS.maxTextMdChars
        );
        const resolutionMd = cleanStr(
          item.resolutionMd ?? item.resolution,
          WRITER_WRITEBACK_LIMITS.maxTextMdChars
        );
        if ((opRaw === 'open' || opRaw === 'update') && !title && !claimId) {
          droppedCount++;
          continue;
        }
        if ((opRaw === 'resolve' || opRaw === 'retract') && !claimId && !title) {
          droppedCount++;
          continue;
        }
        const visRaw = cleanStr(item.visibility, 20);
        const visibility =
          visRaw === 'known-by' ? 'known-by' : visRaw === 'public' ? 'public' : undefined;
        const knownBy = cleanStrList(item.knownBy, WRITER_WRITEBACK_LIMITS.maxEntitiesPerItem);
        if (visibility === 'known-by' && (!knownBy || knownBy.length === 0)) {
          droppedCount++;
          continue;
        }
        const entities = cleanStrList(item.entities, WRITER_WRITEBACK_LIMITS.maxEntitiesPerItem);
        threads.push({
          op: opRaw,
          ...(claimId ? { claimId } : {}),
          ...(title ? { title } : {}),
          ...(summaryMd ? { summaryMd } : {}),
          ...(resolutionMd ? { resolutionMd } : {}),
          ...(entities ? { entities } : {}),
          ...(visibility ? { visibility } : {}),
          ...(knownBy ? { knownBy } : {}),
        });
      }
    }
  }

  let sceneState: WriterSceneStateWriteback | undefined;
  if (raw.sceneState !== undefined) {
    if (!isPlainObj(raw.sceneState)) {
      droppedCount++;
    } else {
      const s = raw.sceneState;
      const location = cleanStr(s.location, 120);
      let outfits: WriterOutfitWriteback[] | undefined;
      if (Array.isArray(s.outfits)) {
        const list: WriterOutfitWriteback[] = [];
        for (const o of s.outfits.slice(0, WRITER_WRITEBACK_LIMITS.maxOutfits)) {
          if (!isPlainObj(o)) {
            droppedCount++;
            continue;
          }
          const entity = cleanStr(o.entity ?? o.character, 120);
          const outfit = cleanStr(o.outfit, 120);
          if (entity && outfit) list.push({ entity, outfit });
          else droppedCount++;
        }
        if (list.length > 0) outfits = list;
      } else if (isPlainObj(s.outfits)) {
        const list: WriterOutfitWriteback[] = [];
        for (const [rawEntity, rawOutfit] of Object.entries(s.outfits).slice(
          0,
          WRITER_WRITEBACK_LIMITS.maxOutfits
        )) {
          const entity = cleanStr(rawEntity, 120);
          const outfit = cleanStr(rawOutfit, 120);
          if (entity && outfit) list.push({ entity, outfit });
          else droppedCount++;
        }
        if (list.length > 0) outfits = list;
      }
      let bgm: string | null | undefined;
      if (s.bgm === null) bgm = null;
      else if (typeof s.bgm === 'string') {
        const trimmed = s.bgm.trim().slice(0, 120);
        bgm = trimmed.length > 0 ? trimmed : null;
      }

      const workControls: Record<string, string | number | boolean | null> = {};
      if (Array.isArray(s.controls)) {
        for (const entry of s.controls.slice(0, WRITER_WRITEBACK_LIMITS.maxControls)) {
          if (!isPlainObj(entry)) {
            droppedCount++;
            continue;
          }
          const key = cleanStr(entry.key ?? entry.id, 100);
          const val = entry.value;
          if (
            key &&
            (val === null ||
              typeof val === 'string' ||
              typeof val === 'boolean' ||
              (typeof val === 'number' && Number.isFinite(val)))
          ) {
            workControls[key] =
              typeof val === 'string'
                ? val.slice(0, WRITER_WRITEBACK_LIMITS.maxControlValueChars)
                : val;
          } else {
            droppedCount++;
          }
        }
      } else if (isPlainObj(s.workControls)) {
        for (const [rawKey, val] of Object.entries(s.workControls).slice(
          0,
          WRITER_WRITEBACK_LIMITS.maxControls
        )) {
          const key = cleanStr(rawKey, 100);
          if (
            key &&
            (val === null ||
              typeof val === 'string' ||
              typeof val === 'boolean' ||
              (typeof val === 'number' && Number.isFinite(val)))
          ) {
            workControls[key] =
              typeof val === 'string'
                ? val.slice(0, WRITER_WRITEBACK_LIMITS.maxControlValueChars)
                : val;
          }
        }
      }

      const workState: Record<string, Json> = {};
      if (Array.isArray(s.state)) {
        for (const entry of s.state.slice(0, WRITER_WRITEBACK_LIMITS.maxStateEntries)) {
          if (!isPlainObj(entry)) {
            droppedCount++;
            continue;
          }
          const key = cleanStr(entry.key ?? entry.id, 100);
          if (!key) {
            droppedCount++;
            continue;
          }
          if (typeof entry.valueJson === 'string') {
            try {
              const parsed = JSON.parse(entry.valueJson) as unknown;
              if (isJsonValue(parsed)) workState[key] = parsed;
              else
                workState[key] = entry.valueJson.slice(
                  0,
                  WRITER_WRITEBACK_LIMITS.maxStateJsonChars
                );
            } catch {
              workState[key] = entry.valueJson.slice(0, WRITER_WRITEBACK_LIMITS.maxStateJsonChars);
            }
          } else if (isJsonValue(entry.value)) {
            workState[key] = entry.value;
          } else {
            droppedCount++;
          }
        }
      } else if (isPlainObj(s.workState)) {
        for (const [rawKey, val] of Object.entries(s.workState).slice(
          0,
          WRITER_WRITEBACK_LIMITS.maxStateEntries
        )) {
          const key = cleanStr(rawKey, 100);
          if (key && isJsonValue(val)) workState[key] = val;
        }
      }

      const appendState: WriterAppendStateWriteback[] = [];
      if (Array.isArray(s.appendState)) {
        for (const entry of s.appendState.slice(0, WRITER_WRITEBACK_LIMITS.maxAppendEntries)) {
          if (!isPlainObj(entry)) {
            droppedCount++;
            continue;
          }
          const key = cleanStr(entry.key ?? entry.id, 100);
          if (!key) {
            droppedCount++;
            continue;
          }
          let item: Json | undefined;
          if (typeof entry.itemJson === 'string') {
            try {
              const parsed = JSON.parse(entry.itemJson) as unknown;
              if (isJsonValue(parsed)) item = parsed;
              else item = entry.itemJson.slice(0, WRITER_WRITEBACK_LIMITS.maxAppendItemJsonChars);
            } catch {
              item = entry.itemJson.slice(0, WRITER_WRITEBACK_LIMITS.maxAppendItemJsonChars);
            }
          } else if (entry.item !== undefined && isJsonValue(entry.item)) {
            item = entry.item;
          } else if (entry.value !== undefined && isJsonValue(entry.value)) {
            item = entry.value;
          }
          if (item === undefined) {
            droppedCount++;
            continue;
          }
          const maxLengthRaw = entry.maxLength;
          const maxLength =
            typeof maxLengthRaw === 'number' &&
            Number.isSafeInteger(maxLengthRaw) &&
            maxLengthRaw >= 1 &&
            maxLengthRaw <= WRITER_WRITEBACK_LIMITS.maxAppendArrayLength
              ? maxLengthRaw
              : undefined;
          const dedupeBy = cleanStr(entry.dedupeBy, 100);
          appendState.push({
            key,
            item,
            ...(maxLength !== undefined ? { maxLength } : {}),
            ...(dedupeBy ? { dedupeBy } : {}),
          });
        }
      }

      const nextSceneState: WriterSceneStateWriteback = {
        ...(location ? { location } : {}),
        ...(outfits ? { outfits } : {}),
        ...(bgm !== undefined ? { bgm } : {}),
        ...(Object.keys(workControls).length > 0 ? { workControls } : {}),
        ...(Object.keys(workState).length > 0 ? { workState } : {}),
        ...(appendState.length > 0 ? { appendState } : {}),
      };
      if (Object.keys(nextSceneState).length > 0) sceneState = nextSceneState;
    }
  }

  const submission: WriterWritebackSubmission = {
    ...(facts.length > 0 ? { facts } : {}),
    ...(epistemics.length > 0 ? { epistemics } : {}),
    ...(threads.length > 0 ? { threads } : {}),
    ...(sceneState ? { sceneState } : {}),
  };
  return {
    submission: Object.keys(submission).length > 0 ? submission : undefined,
    droppedCount,
  };
}

const TRAILING_WRITEBACK_RE =
  /\s*<narrative_writeback\b[^>]*>\s*([\s\S]*?)\s*<\/narrative_writeback>\s*$/iu;
const UNCLOSED_TRAILING_WRITEBACK_RE = /\s*<narrative_writeback\b[\s\S]*$/iu;
const QUICK_WRITEBACK_TAG_RE = /<narrative_writeback\b/iu;

/**
 * Extracts and strips an optional trailing `<narrative_writeback>{...}</narrative_writeback>` block
 * from plain-text writer output so live-streaming Semantic IR runs can commit writeback in 1 call
 * without polluting reader prose or Zone 4 transcript history.
 */
export function extractTrailingNarrativeWriteback(rawText: string): {
  proseText: string;
  submission: WriterWritebackSubmission | undefined;
  droppedCount: number;
  hadTag: boolean;
} {
  if (!QUICK_WRITEBACK_TAG_RE.test(rawText)) {
    return { proseText: rawText, submission: undefined, droppedCount: 0, hadTag: false };
  }
  const match = TRAILING_WRITEBACK_RE.exec(rawText);
  if (!match) {
    // Strip any truncated/unclosed trailing block if prose precedes it so raw JSON never leaks to readers.
    const unclosed = UNCLOSED_TRAILING_WRITEBACK_RE.exec(rawText);
    if (unclosed && unclosed.index > 0) {
      return {
        proseText: rawText.slice(0, unclosed.index),
        submission: undefined,
        droppedCount: 1,
        hadTag: true,
      };
    }
    return { proseText: rawText, submission: undefined, droppedCount: 0, hadTag: false };
  }
  const proseText = rawText.slice(0, match.index);
  if (!proseText.trim()) {
    return { proseText: rawText, submission: undefined, droppedCount: 1, hadTag: false };
  }
  let rawJson = match[1]!.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(rawJson);
  if (fenced) rawJson = fenced[1]!.trim();
  try {
    const parsedJson = JSON.parse(rawJson) as unknown;
    const parsed = parseWriterWritebackArg(parsedJson);
    return {
      proseText,
      submission: parsed.submission,
      droppedCount: parsed.droppedCount,
      hadTag: true,
    };
  } catch {
    return { proseText, submission: undefined, droppedCount: 1, hadTag: true };
  }
}
