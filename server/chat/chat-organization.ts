import { HttpError, text } from '../request-validation.js';
import type { FastifyInstance } from 'fastify';
import {
  chatEndpoints,
  type MoveChat,
  type PersonaChoice,
  type PinChat,
  type UpdateBotDefaults,
} from '#contracts';
import { chatOperations } from '#contracts/operations';
import {
  defaultProfile,
  isLegacyRisuContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type ContentRef,
} from '../../core/product.js';
import type { Store } from '../store.js';
import { loreContextDefaults } from '../story/lore-context-defaults.js';
import { newChatPersona, type BotDefaults } from '../../core/bot-defaults.js';
import type { WorkSession } from '../../core/work-fields.js';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { resolvePackageModules } from '../library/package-features.js';
import { attachableContent } from '../library/product-store.js';

export type ChatOrganization = {
  botId: string;
  organizationRevision: number;
  sortPosition: number;
};
type Row = Record<string, any>;

export class ChatOrganizationStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  bot(botId: string) {
    if (!this.store.db.prepare("SELECT 1 FROM versions WHERE kind='content' AND id=?").get(botId))
      throw new AppError(404, 'LIBRARY_ITEM_DELETED');
    const bot = this.store.product.stored('content', botId);
    if (bot.kind !== 'bot' && (!isLegacyRisuContent(bot) || !bot.package))
      throw new HttpError(400, 'Organization owner must be a bot or package');
    return bot;
  }
  defaults(botId: string): BotDefaults {
    this.bot(botId);
    const row = this.store.db.prepare('SELECT body FROM bot_defaults WHERE bot_id=?').get(botId);
    return row ? JSON.parse(String(row.body)) : { revision: 1, persona: { mode: 'inherit' } };
  }
  updateDefaults({ botId, persona: selection }: UpdateBotDefaults): BotDefaults {
    return this.store.transaction(() => {
      const prior = this.defaults(botId);
      const next: BotDefaults = {
        revision: prior.revision + 1,
        persona:
          selection.mode === 'persona'
            ? { mode: 'persona', persona: this.persona(selection.persona) }
            : selection,
      };
      this.store.db
        .prepare(
          'INSERT INTO bot_defaults(bot_id,body) VALUES(?,?) ON CONFLICT(bot_id) DO UPDATE SET body=excluded.body'
        )
        .run(botId, JSON.stringify(next));
      return next;
    });
  }
  metadata(chatId: string): ChatOrganization | undefined {
    const row = this.store.db
      .prepare('SELECT * FROM chat_organization WHERE chat_id=?')
      .get(chatId) as Row | undefined;
    return row
      ? {
          botId: row.bot_id,
          organizationRevision: row.revision,
          sortPosition: row.sort_position,
        }
      : undefined;
  }
  private orderedIds(botId: string): string[] {
    return (
      this.store.db
        .prepare(
          'SELECT chat_id FROM chat_organization WHERE bot_id=? ORDER BY sort_position,chat_id'
        )
        .all(botId) as Row[]
    ).map((row) => String(row.chat_id));
  }
  private firstPosition(botId: string): number {
    const row = this.store.db
      .prepare('SELECT MIN(sort_position) AS first FROM chat_organization WHERE bot_id=?')
      .get(botId) as Row;
    return row.first === null ? 0 : row.first - 1;
  }
  private setPositions(ids: string[]) {
    const update = this.store.db.prepare(
      'UPDATE chat_organization SET sort_position=? WHERE chat_id=?'
    );
    ids.forEach((id, index) => {
      update.run(index, id);
    });
  }
  private persona({ id }: PersonaChoice): ContentRef {
    const content = this.store.product.available('content', id);
    if (content.kind !== 'persona' && (!isLegacyRisuContent(content) || !content.package))
      throw new HttpError(400, 'Default must be a persona or package');
    return { id, revision: content.revision };
  }
  private optionalPersona(ref: PersonaChoice | null): ContentRef | null {
    return ref === null ? null : this.persona(ref);
  }
  create(
    chatId: string,
    selection: {
      botId?: string;
      persona?: ContentRef | null;
      workSession?: WorkSession;
      modules?: ContentRef[];
    } = {}
  ) {
    if (selection.botId === undefined) throw new HttpError(400, 'A chat requires an owning bot');
    const botId = text(selection.botId, 'bot ID', 100);
    const bot = this.bot(botId);
    this.store.db
      .prepare('INSERT INTO chat_organization VALUES(?,?,1,?)')
      .run(chatId, botId, this.firstPosition(botId));
    const { revision: _revision, ...loreContext } = loreContextDefaults(this.store);
    const profile = {
      ...defaultProfile(chatId),
      loreContext,
      ...(selection.workSession ? { workSession: structuredClone(selection.workSession) } : {}),
    };
    const personaRef = newChatPersona(
      this.defaults(botId).persona,
      selection.persona === undefined ? undefined : this.optionalPersona(selection.persona)
    );
    if (personaRef && this.store.product.isHidden('content', personaRef.id))
      throw new AppError(409, 'CHAT_DEFAULT_PERSONA_DELETED');
    const persona = personaRef ? this.store.product.stored('content', personaRef.id) : null;
    const seenModules = new Set<string>();
    const moduleAttachments: Array<ContentRef & { role: 'module' }> = [];
    for (const ref of selection.modules ?? []) {
      if (seenModules.has(ref.id)) throw new HttpError(400, 'Duplicate module attachment');
      seenModules.add(ref.id);
      const attached = attachableContent(this.store.product, { id: ref.id, role: 'module' }, []);
      if (attached.kind !== 'module') throw new HttpError(400, 'Attachment must be a module');
      moduleAttachments.push({ id: attached.id, revision: attached.revision, role: 'module' });
    }
    const packageAttachments = [
      ...(bot && (isNativeWorkContent(bot) || bot.package)
        ? [{ id: bot.id, revision: bot.revision, role: 'bot' as const }]
        : []),
      ...(persona &&
      (isNativePersonaContent(persona) || (isLegacyRisuContent(persona) && persona.package))
        ? [{ id: persona.id, revision: persona.revision, role: 'persona' as const }]
        : []),
      ...moduleAttachments,
    ];
    if (moduleAttachments.length > 0) {
      resolvePackageModules(this.store.product, packageAttachments, { latest: true });
    }
    if (packageAttachments.length) profile.packageAttachments = packageAttachments;
    this.store.db
      .prepare('INSERT INTO profiles VALUES(?,?)')
      .run(
        chatId,
        JSON.stringify(
          Object.fromEntries(Object.entries(profile).filter(([key]) => key !== 'routes'))
        )
      );
  }
  copy(originalId: string, newId: string) {
    const original = this.metadata(originalId);
    if (!original) throw new HttpError(409, 'Chat organization is missing');
    this.store.db
      .prepare('INSERT INTO chat_organization VALUES(?,?,1,?)')
      .run(newId, original.botId, this.firstPosition(original.botId));
  }
  move({ chatId, beforeChatId = null }: MoveChat) {
    return this.store.transaction(() => {
      this.store.chat(chatId);
      const prior = this.metadata(chatId);
      if (!prior) throw new HttpError(404, 'Chat organization not found');
      const siblings = this.orderedIds(prior.botId).filter((id) => id !== chatId);
      const index = beforeChatId === null ? siblings.length : siblings.indexOf(beforeChatId);
      if (index < 0) throw new HttpError(400, 'Move anchor is outside the bot');
      siblings.splice(index, 0, chatId);
      this.store.db
        .prepare('UPDATE chat_organization SET revision=revision+1 WHERE chat_id=?')
        .run(chatId);
      this.setPositions(siblings);
      this.store.event(chatId, 'organization.updated', chatId);
      return this.store.chat(chatId);
    });
  }
  pin({ chatId, pinned }: PinChat) {
    return this.store.transaction(() => {
      const prior = this.store.chat(chatId);
      if (!!prior.pinnedAt === pinned) return prior;
      this.store.db
        .prepare('UPDATE chats SET pinned_at=? WHERE id=?')
        .run(pinned ? new Date().toISOString() : null, chatId);
      this.store.event(chatId, 'organization.updated', chatId);
      return this.store.chat(chatId);
    });
  }
  assertBotAttachments(
    chatId: string,
    packageAttachments?: Array<ContentRef & { role: 'bot' | 'persona' | 'module' }>
  ) {
    const owner = this.metadata(chatId);
    if (!owner) throw new HttpError(409, 'Chat organization is missing');
    const bots = [
      ...new Set(
        (packageAttachments ?? []).filter((ref) => ref.role === 'bot').map((ref) => ref.id)
      ),
    ];
    if (bots.length !== 1) throw new HttpError(409, 'A chat must keep exactly one owning bot');
    const nextBotId = bots[0]!;
    if (nextBotId !== owner.botId) {
      this.bot(nextBotId);
      const nextPosition = this.firstPosition(nextBotId);
      this.store.db
        .prepare(
          'UPDATE chat_organization SET bot_id=?,revision=revision+1,sort_position=? WHERE chat_id=?'
        )
        .run(nextBotId, nextPosition, chatId);
      this.store.event(chatId, 'organization.updated', chatId);
    }
  }
}

export function chatOrganizationRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
) {
  const org = store.organization;
  const endpoints = chatEndpoints,
    operations = chatOperations;
  registerEndpoint(app, endpoints.readBotDefaults, operations.readBotDefaults, ({ botId }) =>
    org.defaults(botId)
  );
  registerEndpoint(app, endpoints.updateBotDefaults, operations.updateBotDefaults, (input) =>
    org.updateDefaults(input)
  );
  registerEndpoint(app, endpoints.pinChat, operations.pinChat, (input) => {
    const chat = org.pin(input);
    publish(chat.id);
    return chat;
  });
  registerEndpoint(app, endpoints.moveChat, operations.moveChat, (input) => {
    const chat = org.move(input);
    publish(chat.id);
    return chat;
  });
}
