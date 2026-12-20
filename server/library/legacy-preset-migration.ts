import { createHash } from 'node:crypto';
import { isNativePromptProgram } from '../../core/creative-preset.js';
import type { PromptPreset, SavedPromptCombination } from '../../core/product.js';
import {
  promptControls,
  resolveControlValues,
  resolvePromptValues,
  type PromptControl,
  type PromptValue,
  type RisuPrompt,
} from '../../core/risu-prompt.js';
import { recordContentProfileEvents } from '../content-profile-events.js';
import { buildVersionMetadata } from '../db/version-summary.js';
import type { Store } from '../store.js';
import {
  extractExplicitNativePhemeControlValues,
  extractNativeHermeneiaProgram,
  extractNativePhemeProgram,
  matchLegacyPhemeV611,
} from './native-pheme-preset.js';

const sha256Json = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function isEnabledValue(raw: unknown): boolean {
  return raw === true || raw === 1 || raw === '1' || raw === 'true';
}

function mapExplicitHermeneiaValues(
  explicitValues: Readonly<Record<string, PromptValue>>
): Record<string, PromptValue> {
  const out: Record<string, PromptValue> = {};
  if (Object.hasOwn(explicitValues, 'hermeneia_context_integrity')) {
    out.context_integrity = isEnabledValue(explicitValues.hermeneia_context_integrity);
  }
  if (Object.hasOwn(explicitValues, 'hermeneia_adult_fiction_context')) {
    out.adult_context = isEnabledValue(explicitValues.hermeneia_adult_fiction_context);
  } else if (Object.hasOwn(explicitValues, 'hermeneia_adult_context')) {
    out.adult_context = isEnabledValue(explicitValues.hermeneia_adult_context);
  }
  return out;
}

/**
 * Losslessly upgrades saved built-in/custom Phēmē V6.1.1 (RP, Novel, OOC) and Hermēneía (v1.2.x/v1.3.x)
 * `.risup` presets in SQLite (`versions`), along with any workspace option overrides (`prompt_workspace`),
 * saved option combinations (`prompt-combination`), and per-chat fixed/pending options (`chat_prompt_options`,
 * `chat_option_pending`). Non-Phēmē / older V5.x `.risup` presets remain untouched as `RisuPrompt`.
 */
export function migrateLegacyNativePresets(store: Store): void {
  const candidateRows = store.db
    .prepare(
      `SELECT v.id AS id, v.revision AS revision, v.body AS body
       FROM versions v
       WHERE v.kind = 'prompt-preset'
         AND json_extract(v.body, '$.program.kind') IS NULL`
    )
    .all() as { id: string; revision: number; body: string }[];

  if (candidateRows.length === 0) return;

  type MigratedEntry = {
    id: string;
    oldPreset: PromptPreset;
    oldProgram: RisuPrompt;
    newPreset: PromptPreset;
    newControls: PromptControl[];
    definitionHash: string;
    mapExplicitValues: (raw: Readonly<Record<string, PromptValue>>) => Record<string, PromptValue>;
    mapFullCombinationValues: (
      raw: Readonly<Record<string, PromptValue>>
    ) => Record<string, PromptValue>;
  };

  const toMigrate: MigratedEntry[] = [];

  for (const row of candidateRows) {
    let parsed: PromptPreset;
    try {
      parsed = JSON.parse(row.body) as PromptPreset;
    } catch {
      continue;
    }
    if (!parsed || isNativePromptProgram(parsed.program)) continue;
    const oldProgram = parsed.program;

    if (parsed.role === 'main') {
      const match = matchLegacyPhemeV611(oldProgram);
      if (!match) continue;
      let nativeProgram: ReturnType<typeof extractNativePhemeProgram>;
      try {
        nativeProgram = extractNativePhemeProgram(oldProgram, parsed.values);
      } catch {
        continue;
      }
      const newControls = promptControls(nativeProgram);
      const resolvedPresetValues = resolvePromptValues(
        nativeProgram,
        nativeProgram.defaultControlValues ?? {}
      );
      const nextRevision = Number(row.revision) + 1;
      const newPreset: PromptPreset = {
        ...parsed,
        id: row.id,
        revision: nextRevision,
        program: nativeProgram,
        values: resolvedPresetValues,
      };
      const sourceControls = promptControls(oldProgram);
      const sourceControlIds = new Set(sourceControls.map((c) => c.id));
      const mapExplicit = (raw: Readonly<Record<string, PromptValue>>) =>
        extractExplicitNativePhemeControlValues(match.dialect, raw, nativeProgram.controls ?? []);
      const mapFull = (raw: Readonly<Record<string, PromptValue>>) => {
        const filteredSource: Record<string, PromptValue> = {};
        for (const [k, v] of Object.entries(raw)) {
          if (sourceControlIds.has(k)) filteredSource[k] = v;
        }
        const resolvedOld = resolveControlValues(sourceControls, filteredSource);
        const explicitMapped = extractExplicitNativePhemeControlValues(
          match.dialect,
          resolvedOld,
          nativeProgram.controls ?? []
        );
        return resolveControlValues(newControls, explicitMapped);
      };
      toMigrate.push({
        id: row.id,
        oldPreset: parsed,
        oldProgram,
        newPreset,
        newControls,
        definitionHash: sha256Json(newControls),
        mapExplicitValues: mapExplicit,
        mapFullCombinationValues: mapFull,
      });
    } else if (parsed.role === 'translation') {
      const nativeProgram = extractNativeHermeneiaProgram(oldProgram, parsed.values);
      if (!nativeProgram) continue;
      const newControls = promptControls(nativeProgram);
      const resolvedPresetValues = resolvePromptValues(
        nativeProgram,
        nativeProgram.defaultControlValues ?? {}
      );
      const nextRevision = Number(row.revision) + 1;
      const newPreset: PromptPreset = {
        ...parsed,
        id: row.id,
        revision: nextRevision,
        program: nativeProgram,
        values: resolvedPresetValues,
      };
      toMigrate.push({
        id: row.id,
        oldPreset: parsed,
        oldProgram,
        newPreset,
        newControls,
        definitionHash: sha256Json(newControls),
        mapExplicitValues: mapExplicitHermeneiaValues,
        mapFullCombinationValues: (raw) =>
          resolveControlValues(newControls, mapExplicitHermeneiaValues(raw)),
      });
    }
  }

  if (toMigrate.length === 0) return;

  store.transaction(() => {
    const upsertVersion = store.db.prepare(
      `INSERT INTO versions(kind, id, revision, body, title, subkind, summary_json)
       VALUES(?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET
         revision = excluded.revision,
         body = excluded.body,
         title = excluded.title,
         subkind = excluded.subkind,
         summary_json = excluded.summary_json`
    );
    const byId = new Map(toMigrate.map((entry) => [entry.id, entry]));
    const byOwnerKey = new Map(toMigrate.map((entry) => [`preset:${entry.id}`, entry]));

    for (const entry of toMigrate) {
      const meta = buildVersionMetadata(
        'prompt-preset',
        entry.newPreset as unknown as Record<string, unknown>
      );
      upsertVersion.run(
        'prompt-preset',
        entry.id,
        entry.newPreset.revision,
        JSON.stringify(entry.newPreset),
        meta.title,
        meta.subkind,
        meta.summaryJson
      );
      recordContentProfileEvents(store.db, 'prompt-preset', entry.id);
    }

    // 1. Update prompt_workspace explicit selection values if bound to a migrated preset
    const wsRow = store.db.prepare('SELECT body FROM prompt_workspace WHERE id = 1').get() as
      | { body: string }
      | undefined;
    if (wsRow) {
      try {
        const ws = JSON.parse(wsRow.body) as Record<string, unknown>;
        let wsChanged = false;
        for (const role of ['main', 'translation'] as const) {
          const sel = ws[role];
          if (!sel || typeof sel !== 'object' || Array.isArray(sel)) continue;
          const record = sel as Record<string, unknown>;
          const presetId = typeof record.presetId === 'string' ? record.presetId : undefined;
          const migrated = presetId ? byId.get(presetId) : undefined;
          if (!migrated) continue;
          const rawVals =
            record.values && typeof record.values === 'object' && !Array.isArray(record.values)
              ? (record.values as Record<string, PromptValue>)
              : {};
          record.values = migrated.mapExplicitValues(rawVals);
          if ('program' in record) {
            record.program = migrated.newPreset.program;
            record.presetRevision = migrated.newPreset.revision;
            record.defaultValues = migrated.newPreset.values;
            record.values = { ...migrated.newPreset.values, ...(record.values as object) };
          }
          wsChanged = true;
        }
        if (wsChanged) {
          store.db
            .prepare('UPDATE prompt_workspace SET body = ? WHERE id = 1')
            .run(JSON.stringify(ws));
        }
      } catch {
        // Leave corrupted workspace row untouched for standard validation to report.
      }
    }

    // 2. Update saved prompt-combination rows owned by migrated presets
    const comboRows = store.db
      .prepare(
        `SELECT v.id AS id, v.revision AS revision, v.body AS body
         FROM versions v
         WHERE v.kind = 'prompt-combination'`
      )
      .all() as { id: string; revision: number; body: string }[];
    for (const row of comboRows) {
      try {
        const combo = JSON.parse(row.body) as SavedPromptCombination;
        if (combo.owner?.kind !== 'preset') continue;
        const migrated = byId.get(combo.owner.id);
        if (!migrated) continue;
        const nextRevision = Number(row.revision) + 1;
        const updatedCombo: SavedPromptCombination = {
          ...combo,
          revision: nextRevision,
          controls: migrated.newControls,
          values: migrated.mapFullCombinationValues(combo.values ?? {}),
        };
        const meta = buildVersionMetadata(
          'prompt-combination',
          updatedCombo as unknown as Record<string, unknown>
        );
        upsertVersion.run(
          'prompt-combination',
          row.id,
          nextRevision,
          JSON.stringify(updatedCombo),
          meta.title,
          meta.subkind,
          meta.summaryJson
        );
      } catch {
        // Skip malformed combination row.
      }
    }

    // 3. Update chat_prompt_options & chat_option_pending bound to migrated presets
    const chatOptionRows = store.db
      .prepare('SELECT chat_id AS chatId, revision, body FROM chat_prompt_options')
      .all() as { chatId: string; revision: number; body: string }[];
    const updateChatOption = store.db.prepare(
      'UPDATE chat_prompt_options SET body = ? WHERE chat_id = ?'
    );
    for (const row of chatOptionRows) {
      try {
        const parsed = JSON.parse(row.body) as {
          binding?: { owner?: string; definitionHash?: string } | null;
          values?: Record<string, PromptValue>;
          definitions?: PromptControl[];
        };
        const owner = parsed.binding?.owner;
        const migrated = owner ? byOwnerKey.get(owner) : undefined;
        if (!migrated) continue;
        const nextBody = {
          ...parsed,
          binding: {
            owner: `preset:${migrated.id}`,
            definitionHash: migrated.definitionHash,
          },
          values: migrated.mapExplicitValues(parsed.values ?? {}),
          definitions: migrated.newControls,
        };
        updateChatOption.run(JSON.stringify(nextBody), row.chatId);
      } catch {
        // Skip malformed row.
      }
    }

    const pendingRows = store.db.prepare('SELECT id, body FROM chat_option_pending').all() as {
      id: string;
      body: string;
    }[];
    const updatePending = store.db.prepare('UPDATE chat_option_pending SET body = ? WHERE id = ?');
    for (const row of pendingRows) {
      try {
        const parsed = JSON.parse(row.body) as {
          id: string;
          chatId: string;
          binding?: { owner?: string; definitionHash?: string };
          values?: Record<string, PromptValue>;
          createdAt: string;
        };
        const owner = parsed.binding?.owner;
        const migrated = owner ? byOwnerKey.get(owner) : undefined;
        if (!migrated) continue;
        const nextValues = migrated.mapExplicitValues(parsed.values ?? {});
        if (Object.keys(nextValues).length === 0) {
          store.db.prepare('DELETE FROM chat_option_pending WHERE id = ?').run(row.id);
          continue;
        }
        updatePending.run(
          JSON.stringify({
            ...parsed,
            binding: {
              owner: `preset:${migrated.id}`,
              definitionHash: migrated.definitionHash,
            },
            values: nextValues,
          }),
          row.id
        );
      } catch {
        // Skip malformed pending row.
      }
    }
    store.invalidated('resources');
  });
}
