import { createHash } from 'node:crypto';
import { isNativeTranslationProgram } from '../../core/creative-preset.js';
import type { PromptPreset, SavedPromptCombination } from '../../core/product.js';
import {
  promptControls,
  resolveControlValues,
  resolvePromptValues,
  type PromptControl,
  type PromptValue,
} from '../../core/risu-prompt.js';
import { buildVersionMetadata } from '../db/version-summary.js';
import type { Store } from '../store.js';
import { builtinPromptTemplate } from './builtin-prompts.js';
import { saveResource } from './resource-service.js';

const HERMENEIA_V2_UPGRADE_METADATA_KEY = 'builtin_hermeneia_v2_upgraded';
const HERMENEIA_V21_UPGRADE_METADATA_KEY = 'builtin_hermeneia_v21_upgraded';
const STOCK_HERMENEIA_V2_CONTENT_SHA256 =
  '8b9b2169e0b7d70de4f335e573bf932cb29c0d1dc4920ef2960fe715f3034eab';
const STOCK_HERMENEIA_V1_3_0_CONTENT_SHA256 =
  'fe1730edefb569191cdd75677d90f7cae3bb2d76ddd7b2da45c282e803687f05';

const sha256Json = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function isStockCandidate(preset: PromptPreset, includeLegacy: boolean): boolean {
  if (preset.role !== 'translation' || !isNativeTranslationProgram(preset.program)) return false;
  if (preset.program.origin?.family !== 'hermeneia') return false;
  const edition = preset.program.origin.edition;
  const digest = sha256Json({
    constitution: preset.program.constitution,
    direction: preset.program.direction,
    controls: preset.program.controls,
  });
  return (
    (edition === 'v2.0.0' && digest === STOCK_HERMENEIA_V2_CONTENT_SHA256) ||
    (includeLegacy && edition === 'v1.3.0' && digest === STOCK_HERMENEIA_V1_3_0_CONTENT_SHA256)
  );
}

/**
 * @deprecated 1.x one-time upgrade adapter for unmodified stock Hermēneía v1.3.0 / v2.0.0 presets (v2.0 removal).
 * Upgrades unmodified stock Hermēneía saved prompt presets once to v2.1.0 on startup,
 * recording a standard `resource_undo_entries` undo snapshot so the upgrade remains reversible
 * in Studio while leaving any user-edited preset completely untouched.
 */
export function upgradeUnmodifiedBuiltinHermeneiaPresets(store: Store): void {
  const already = store.db
    .prepare('SELECT value FROM app_metadata WHERE key = ?')
    .get(HERMENEIA_V21_UPGRADE_METADATA_KEY) as { value: string } | undefined;
  if (already?.value === '1') return;
  // An earlier migration may have been deliberately undone in Studio.
  const includeLegacy = !store.db
    .prepare("SELECT 1 FROM app_metadata WHERE key = ? AND value = '1'")
    .get(HERMENEIA_V2_UPGRADE_METADATA_KEY);

  const rows = store.db
    .prepare(
      `SELECT v.id AS id, v.revision AS revision, v.body AS body
       FROM versions v
       WHERE v.kind = 'prompt-preset'`
    )
    .all() as { id: string; revision: number; body: string }[];

  const v2Template = builtinPromptTemplate('hermeneia');
  if (!v2Template || !isNativeTranslationProgram(v2Template.program)) return;
  const v2Program = v2Template.program;
  const newControls: PromptControl[] = promptControls(v2Program);
  const newDefinitionHash = sha256Json(newControls);

  const targets: PromptPreset[] = [];
  for (const row of rows) {
    let parsed: PromptPreset;
    try {
      parsed = JSON.parse(row.body) as PromptPreset;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (!isStockCandidate(parsed, includeLegacy)) continue;
    targets.push({ ...parsed, id: row.id, revision: Number(row.revision) });
  }

  store.transaction(() => {
    const upgradedIds = new Set<string>();
    for (const previous of targets) {
      const nextTitle = previous.title.replace(/\bv(?:1\.3|2\.0)\.0\b/iu, 'v2.1.0');
      const nextValues = resolvePromptValues(v2Program, previous.values ?? {});
      saveResource(store, {
        kind: 'prompt-preset',
        id: previous.id,
        expectedRevision: previous.revision,
        model: {
          title: nextTitle,
          role: 'translation',
          program: structuredClone(v2Program),
          values: nextValues,
        },
      });
      upgradedIds.add(previous.id);
    }

    if (upgradedIds.size > 0) {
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
          if (combo.owner?.kind !== 'preset' || !upgradedIds.has(combo.owner.id)) continue;
          const nextRevision = Number(row.revision) + 1;
          const updatedCombo: SavedPromptCombination = {
            ...combo,
            revision: nextRevision,
            controls: newControls,
            values: resolveControlValues(newControls, combo.values ?? {}),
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
        } catch {}
      }

      const ownerKeys = new Map([...upgradedIds].map((id) => [`preset:${id}`, id]));
      const chatOptionRows = store.db
        .prepare('SELECT chat_id AS chatId, body FROM chat_prompt_options')
        .all() as { chatId: string; body: string }[];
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
          const presetId = owner ? ownerKeys.get(owner) : undefined;
          if (!presetId) continue;
          updateChatOption.run(
            JSON.stringify({
              ...parsed,
              binding: {
                owner: `preset:${presetId}`,
                definitionHash: newDefinitionHash,
              },
              definitions: newControls,
            }),
            row.chatId
          );
        } catch {}
      }

      const pendingRows = store.db.prepare('SELECT id, body FROM chat_option_pending').all() as {
        id: string;
        body: string;
      }[];
      const updatePending = store.db.prepare(
        'UPDATE chat_option_pending SET body = ? WHERE id = ?'
      );
      for (const row of pendingRows) {
        try {
          const parsed = JSON.parse(row.body) as {
            binding?: { owner?: string; definitionHash?: string };
            [key: string]: unknown;
          };
          const owner = parsed.binding?.owner;
          const presetId = owner ? ownerKeys.get(owner) : undefined;
          if (!presetId) continue;
          updatePending.run(
            JSON.stringify({
              ...parsed,
              binding: {
                owner: `preset:${presetId}`,
                definitionHash: newDefinitionHash,
              },
            }),
            row.id
          );
        } catch {}
      }
      store.invalidated('resources');
    }

    store.db
      .prepare(
        `INSERT INTO app_metadata(key, value) VALUES(?, '1')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(HERMENEIA_V21_UPGRADE_METADATA_KEY);
  });
}
