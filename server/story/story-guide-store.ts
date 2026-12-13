import { isDeepStrictEqual } from 'node:util';
import type { StoryGuideUpdate, UpdateStoryGuideInput } from '#contracts';
import {
  defaultStoryGuideConfig,
  normalizeStoryGuideCards,
  normalizeStoryGuideConfig,
  type StoryGuideBrief,
  type StoryGuideCharacterCard,
  type StoryGuideConfig,
  type StoryGuideDetail,
  type StoryGuideState,
} from '../../core/story-guide.js';
import type { RunSnapshot } from '../../core/types.js';
import { AppError, assertRevision } from '../app-errors.js';
import type { Store } from '../store.js';

export class StoryGuideStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  get(chatId: string): StoryGuideState {
    this.store.chat(chatId);
    const row = this.store.db
      .prepare('SELECT revision,config,brief,cards FROM chat_story_guides WHERE chat_id=?')
      .get(chatId);
    return row
      ? {
          revision: Number(row.revision),
          config: normalizeStoryGuideConfig(JSON.parse(String(row.config))),
          brief: row.brief === null ? null : (JSON.parse(String(row.brief)) as StoryGuideBrief),
          cards:
            row.cards === null || row.cards === undefined
              ? []
              : normalizeStoryGuideCards(JSON.parse(String(row.cards))),
        }
      : { revision: 0, config: defaultStoryGuideConfig(), brief: null, cards: [] };
  }

  saveCards(
    chatId: string,
    cards: readonly StoryGuideCharacterCard[],
    expectedRevision?: number
  ): StoryGuideDetail {
    const normalized = normalizeStoryGuideCards(cards);
    return this.store.transaction(() => {
      this.store.writableChat(chatId);
      const hasRow = Boolean(
        this.store.db.prepare('SELECT 1 FROM chat_story_guides WHERE chat_id=?').get(chatId)
      );
      const current = this.get(chatId);
      if (expectedRevision !== undefined) assertRevision(current.revision, expectedRevision);
      if (hasRow && isDeepStrictEqual(current.cards, normalized)) {
        return this.detail(chatId);
      }
      const nextRevision = expectedRevision !== undefined ? current.revision + 1 : current.revision;
      this.store.db
        .prepare(
          `INSERT INTO chat_story_guides(chat_id,revision,config,brief,cards) VALUES(?,?,?,NULL,?)
          ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,cards=excluded.cards`
        )
        .run(chatId, nextRevision, JSON.stringify(current.config), JSON.stringify(normalized));
      this.store.event(chatId, 'story-guide.updated', chatId);
      return this.detail(chatId);
    });
  }

  detail(chatId: string): StoryGuideDetail {
    const chat = this.store.chat(chatId);
    const state = this.get(chatId);
    const activeSourceIds = JSON.stringify(
      this.store.history(chat.headRevision).map((item) => item.revision)
    );
    const activeBranchFilter = `(
      (r.source_revision IS NOT NULL AND r.source_revision IN (SELECT value FROM json_each(?))) OR
      (r.source_revision IS NULL AND r.parent_revision IS ?)
    )`;
    const writerIncludesGuide = `a.job_id IS NULL AND a.usage_kind='writing' AND
      json_extract(a.request,'$.requestReceipt.storyGuide.status')='included'`;
    const last = this.store.db
      .prepare(
        `SELECT r.status,
          COALESCE(json_extract(r.snapshot,'$.storyGuideReceipt'),
            json_extract(r.snapshot,'$.storyGuide')) AS guide,
          EXISTS (SELECT 1 FROM attempts a WHERE a.run_id=r.id AND ${writerIncludesGuide}) AS used
          FROM runs r WHERE r.chat_id=? AND ${activeBranchFilter}
          ORDER BY r.rowid DESC LIMIT 1`
      )
      .get(chatId, activeSourceIds, chat.headRevision) as Record<string, unknown> | undefined;
    const guide = last?.guide
      ? (JSON.parse(String(last.guide)) as RunSnapshot['storyGuideReceipt'])
      : undefined;
    const lastWithBrief = this.store.db
      .prepare(
        `SELECT COALESCE(json_extract(r.snapshot,'$.storyGuideReceipt.brief'),json_extract(r.snapshot,'$.storyGuide.brief')) AS brief
          FROM attempts a JOIN runs r ON r.id=a.run_id WHERE r.chat_id=? AND ${activeBranchFilter} AND (
            json_type(r.snapshot,'$.storyGuideReceipt.brief')='object' OR
            json_type(r.snapshot,'$.storyGuide.brief')='object'
          ) AND ${writerIncludesGuide} ORDER BY r.rowid DESC LIMIT 1`
      )
      .get(chatId, activeSourceIds, chat.headRevision) as Record<string, unknown> | undefined;
    const runBrief = lastWithBrief
      ? (JSON.parse(String(lastWithBrief.brief)) as StoryGuideBrief)
      : null;
    const previewBrief =
      state.brief?.origin === 'preview' &&
      state.brief.parentRevision === chat.headRevision &&
      (!runBrief || state.brief.createdAt >= runBrief.createdAt)
        ? state.brief
        : null;
    return {
      ...state,
      brief: previewBrief ?? runBrief,
      ...(guide
        ? {
            latestRun: {
              status: String(last!.status),
              used: !!guide.brief && last!.used === 1,
              ...(guide.error ? { error: guide.error } : {}),
            },
          }
        : {}),
    };
  }

  savePreviewBrief(chatId: string, brief: StoryGuideBrief): StoryGuideDetail {
    return this.store.transaction(() => {
      this.store.writableChat(chatId);
      const current = this.get(chatId);
      const stored: StoryGuideBrief = { ...structuredClone(brief), origin: 'preview' };
      delete stored.runId;
      this.store.db
        .prepare(
          `INSERT INTO chat_story_guides(chat_id,revision,config,brief,cards) VALUES(?,?,?,?,?)
          ON CONFLICT(chat_id) DO UPDATE SET brief=excluded.brief`
        )
        .run(
          chatId,
          current.revision,
          JSON.stringify(current.config),
          JSON.stringify(stored),
          JSON.stringify(current.cards)
        );
      this.store.event(chatId, 'story-guide.generated', chatId);
      return this.detail(chatId);
    });
  }

  clearPreviewBrief(chatId: string): StoryGuideDetail {
    return this.store.transaction(() => {
      this.store.writableChat(chatId);
      const current = this.get(chatId);
      if (current.brief?.origin === 'preview') {
        this.store.db
          .prepare('UPDATE chat_story_guides SET brief=NULL WHERE chat_id=?')
          .run(chatId);
        this.store.event(chatId, 'story-guide.updated', chatId);
      }
      return this.detail(chatId);
    });
  }

  private writeRow(chatId: string, revision: number, config: StoryGuideConfig): StoryGuideState {
    this.store.db
      .prepare(`INSERT INTO chat_story_guides(chat_id,revision,config,brief) VALUES(?,?,?,NULL)
        ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,config=excluded.config`)
      .run(chatId, revision, JSON.stringify(config));
    this.store.event(chatId, 'story-guide.updated', chatId);
    return this.get(chatId);
  }

  applyUpdate(input: UpdateStoryGuideInput): { detail: StoryGuideDetail; changed: boolean } {
    return this.store.transaction(() => {
      this.store.writableChat(input.chatId);
      const current = this.get(input.chatId);
      assertRevision(current.revision, input.expectedRevision);
      const nextConfig = 'config' in input ? input.config : { ...current.config, ...input.changes };
      const changed = !isDeepStrictEqual(current.config, nextConfig);
      if (changed) this.writeRow(input.chatId, current.revision + 1, nextConfig);
      return { detail: this.detail(input.chatId), changed };
    });
  }

  update(chatId: string, { expectedRevision, config }: StoryGuideUpdate): StoryGuideState {
    return this.store.transaction(() => {
      this.store.writableChat(chatId);
      const current = this.get(chatId);
      if (current.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
      if (isDeepStrictEqual(current.config, config)) return current;
      return this.writeRow(chatId, current.revision + 1, config);
    });
  }

  saveBrief(chatId: string, brief: StoryGuideBrief): boolean {
    if (!brief.runId) return false;
    return this.store.transaction(() => {
      const row = this.store.db
        .prepare(
          "SELECT parent_revision,snapshot FROM runs WHERE id=? AND chat_id=? AND status IN ('queued','running')"
        )
        .get(brief.runId!, chatId);
      if (!row || row.parent_revision !== brief.parentRevision) return false;
      const snapshot = JSON.parse(String(row.snapshot)) as RunSnapshot;
      const current = this.get(chatId);
      if (!current.config.enabled) return false;
      const replacement = snapshot.replacement;
      const expectedHead = replacement?.sourceRevision ?? brief.parentRevision;
      if (this.store.chat(chatId).headRevision !== expectedHead) return false;
      const stored: StoryGuideBrief = { ...structuredClone(brief), origin: 'run' };
      this.store.db
        .prepare('UPDATE chat_story_guides SET brief=? WHERE chat_id=?')
        .run(JSON.stringify(stored), chatId);
      this.store.event(chatId, 'story-guide.generated', brief.runId!);
      return true;
    });
  }
}
