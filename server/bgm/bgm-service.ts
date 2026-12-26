import {
  BGM_MAX_CANDIDATES,
  parseBgmDirectorResponse,
  parseBgmRerankResponse,
  resolveBgmProviderOrder,
  type BgmMoodBrief,
  type BgmProviderMode,
  type BgmTrack,
  type ChatBgmState,
} from '../../core/bgm.js';
import {
  isNativeWorkContent,
  modelTimeoutMs,
  workspaceModelRef,
  type Connection,
  type ModelPreset,
} from '../../core/product.js';
import {
  executeProvider,
  ProviderContractError,
  transportConnection,
  type ProviderExecutionOptions,
  type ProviderResult,
} from '../../core/transport.js';
import type { AdvanceChatBgm, SelectChatBgm, UpdateChatBgmState } from '#contracts';
import { AppError } from '../app-errors.js';
import { releaseAttemptById } from '../execution/execution-retention.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import type { CredentialStore } from '../providers/credentials.js';
import type { Store } from '../store.js';
import {
  bgmModelRequest,
  buildBgmDirectorPrompt,
  buildBgmRerankPrompt,
  type BgmSceneSnippet,
} from './bgm-director.js';
import {
  buildSearchCacheKey,
  readCachedBgmSearch,
  searchBgmProvider,
  storeCachedBgmSearch,
  type BgmFetch,
  type BgmProviderSearchFn,
} from './bgm-providers.js';
import {
  BGM_CREDENTIAL_IDS,
  bgmSettings,
  blockBgmTrack,
  blockedTrackKeySet,
  readChatBgmState,
  writeChatBgmState,
} from './bgm-settings.js';

type BgmServiceOptions = Pick<ProviderExecutionOptions, 'resolveCredential' | 'executeCodex'> & {
  credentials: CredentialStore;
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
  publish: (chatId: string) => void;
  fetchImpl?: BgmFetch;
  searchProvider?: BgmProviderSearchFn;
};

type SourceRow = {
  id: string;
  parentRevision: string | null;
  text: string;
  requestText: string | null;
};

export class ChatBgmService {
  private readonly active = new Map<string, AbortController>();
  private readonly store: Store;
  private readonly options: BgmServiceOptions;

  constructor(store: Store, options: BgmServiceOptions) {
    this.store = store;
    this.options = options;
  }

  cancel(chatId: string): void {
    this.active.get(chatId)?.abort();
  }

  private hasNativeWorkAudio(chatId: string): boolean {
    try {
      const profile = this.store.product.profile(chatId);
      const botId = profile.packageAttachments?.find((item) => item.role === 'bot')?.id;
      if (!botId) return false;
      const content = this.store.product.stored('content', botId);
      if (!isNativeWorkContent(content)) return false;
      const tracks = content.work.audio?.tracks;
      return Array.isArray(tracks) && tracks.length > 0;
    } catch {
      return false;
    }
  }

  private recentBranchScenes(
    chatId: string,
    limit = 3
  ): { headId: string | null; scenes: BgmSceneSnippet[] } {
    const chat = this.store.chat(chatId);
    const headId = chat.headRevision;
    if (!headId) return { headId: null, scenes: [] };
    const stmt = this.store.db.prepare(
      'SELECT id, parent_revision AS parentRevision, text, request_text AS requestText FROM sources WHERE chat_id=? AND id=?'
    );
    const reversed: BgmSceneSnippet[] = [];
    const seen = new Set<string>();
    let cursor: string | null = headId;
    while (cursor && reversed.length < limit && !seen.has(cursor)) {
      seen.add(cursor);
      const row = stmt.get(chatId, cursor) as SourceRow | undefined;
      if (!row) break;
      reversed.push({ request: row.requestText, text: row.text });
      cursor = row.parentRevision;
    }
    return { headId, scenes: reversed.reverse() };
  }

  private configuredCredentials(): Record<'jamendo' | 'youtube', string | undefined> {
    return {
      jamendo: this.options.credentials.get(BGM_CREDENTIAL_IDS.jamendo),
      youtube: this.options.credentials.get(BGM_CREDENTIAL_IDS.youtube),
    };
  }

  private resolveModel(): { model: ModelPreset; connection: Connection } {
    const ref = workspaceModelRef(promptWorkspace(this.store), 'bgm');
    if (!ref) throw new AppError(400, 'BGM_MODEL_UNSET');
    const model = structuredClone(this.store.product.available('model', ref.id));
    if (model.enabled === false) throw new AppError(400, 'BGM_MODEL_DISABLED');
    const connection = structuredClone(this.store.product.stored('connection', model.connectionId));
    this.store.product.authorize(connection);
    return { model, connection };
  }

  private async runModelCall(
    chatId: string,
    model: ModelPreset,
    connection: Connection,
    prompt: { contract: string; task: string; maxOutputTokens?: number },
    signal: AbortSignal
  ): Promise<ProviderResult> {
    const authorize = () => {
      if (signal.aborted) throw new ProviderContractError('BGM_CANCELLED');
      this.store.chat(chatId);
      const current = this.store.product.available('model', model.id);
      if (current.enabled === false) throw new ProviderContractError('BGM_MODEL_DISABLED');
      this.store.product.authorize(connection);
    };
    authorize();
    const request = bgmModelRequest(model, connection, prompt);
    let attempt: string | undefined;
    let result: ProviderResult | undefined;
    try {
      result = await executeProvider(transportConnection(connection), request, {
        resolveCredential: this.options.resolveCredential,
        executeCodex: this.options.executeCodex,
        signal,
        timeoutMs: Math.min(modelTimeoutMs(model), 60_000),
        beforeTurn: authorize,
        onWire: (wire) => {
          authorize();
          if (attempt) throw new ProviderContractError('BGM_DUPLICATE_SEND');
          attempt = this.store.product.startAttempt(chatId, null, null, wire);
        },
      });
      if (attempt) {
        this.store.product.finishAttempt(attempt, result);
        releaseAttemptById(this.store.db, attempt);
      }
      return result;
    } catch (error) {
      if (attempt && !result) {
        try {
          this.store.product.finishAttempt(attempt, {
            status: 'error',
            text: '',
            toolCalls: [],
            refusal: null,
            error: {
              code: error instanceof ProviderContractError ? error.code : 'BGM_SELECTION_FAILED',
            },
            usage: {
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
              raw: null,
              priceRevision: null,
            },
            opaqueState: null,
          });
          releaseAttemptById(this.store.db, attempt);
        } catch {}
      }
      throw error;
    }
  }

  private persistAndPublish(chatId: string, state: ChatBgmState, entityId: string): ChatBgmState {
    this.store.transaction(() => {
      this.store.chat(chatId);
      writeChatBgmState(this.store.db, state);
      this.store.event(chatId, 'chat.bgm.updated', entityId);
    });
    this.options.publish(chatId);
    return state;
  }

  afterSource(_runId: string, sourceId: string): void {
    try {
      const source = this.store.source(sourceId);
      const chatId = source.chatId;
      const settings = bgmSettings(this.store.db);
      const state = readChatBgmState(this.store.db, chatId);
      const effectiveEnabled = state.enabled ?? settings.enabled;
      if (!effectiveEnabled) return;
      if (settings.preferWorkBgm && state.enabled !== true && this.hasNativeWorkAudio(chatId)) {
        return;
      }
      if (state.sourceId === sourceId) return;

      const ref = workspaceModelRef(promptWorkspace(this.store), 'bgm');
      if (!ref) return;
      const creds = this.configuredCredentials();
      const providerMode = state.providerOverride ?? settings.providerMode;
      const order = resolveBgmProviderOrder(providerMode, {
        jamendo: Boolean(creds.jamendo),
        youtube: Boolean(creds.youtube),
      });
      if (order.length === 0) return;

      if (state.locked && state.currentTrack) {
        const next: ChatBgmState = {
          ...state,
          revision: state.revision + 1,
          sourceId,
          turnsSinceChange: state.turnsSinceChange + 1,
          updatedAt: new Date().toISOString(),
        };
        writeChatBgmState(this.store.db, next);
        return;
      }

      this.active.get(chatId)?.abort();
      const controller = new AbortController();
      this.active.set(chatId, controller);
      this.options.track(
        this.executeSelection(chatId, {
          force: false,
          sourceId,
          controller,
        })
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            if (this.active.get(chatId) === controller) this.active.delete(chatId);
          })
      );
    } catch {}
  }

  async selectForChat(chatId: string, input: Omit<SelectChatBgm, 'chatId'>): Promise<ChatBgmState> {
    this.store.chat(chatId);
    const settings = bgmSettings(this.store.db);
    const state = readChatBgmState(this.store.db, chatId);
    const providerMode = input.providerMode ?? state.providerOverride ?? settings.providerMode;
    const creds = this.configuredCredentials();
    const order = resolveBgmProviderOrder(providerMode, {
      jamendo: Boolean(creds.jamendo),
      youtube: Boolean(creds.youtube),
    });
    if (order.length === 0) {
      throw new AppError(400, 'BGM_PROVIDER_KEY_MISSING');
    }
    this.resolveModel();
    const { headId, scenes } = this.recentBranchScenes(chatId, 3);
    if (scenes.length === 0) {
      throw new AppError(400, 'BGM_NO_SCENE');
    }

    this.active.get(chatId)?.abort();
    const controller = new AbortController();
    this.active.set(chatId, controller);
    try {
      return await this.executeSelection(chatId, {
        force: input.force ?? true,
        providerMode,
        sourceId: headId,
        controller,
      });
    } finally {
      if (this.active.get(chatId) === controller) this.active.delete(chatId);
    }
  }

  private async executeSelection(
    chatId: string,
    opts: {
      force: boolean;
      providerMode?: BgmProviderMode;
      sourceId: string | null;
      controller: AbortController;
    }
  ): Promise<ChatBgmState> {
    const settings = bgmSettings(this.store.db);
    const initial = readChatBgmState(this.store.db, chatId);
    const { headId, scenes } = this.recentBranchScenes(chatId, 3);
    const targetSourceId = opts.sourceId ?? headId;
    if (scenes.length === 0) return initial;

    const { model, connection } = this.resolveModel();
    const providerMode = opts.providerMode ?? initial.providerOverride ?? settings.providerMode;
    const creds = this.configuredCredentials();
    const providerOrder = resolveBgmProviderOrder(providerMode, {
      jamendo: Boolean(creds.jamendo),
      youtube: Boolean(creds.youtube),
    });
    if (providerOrder.length === 0) {
      throw new AppError(400, 'BGM_PROVIDER_KEY_MISSING');
    }

    const selectingState: ChatBgmState = {
      ...initial,
      revision: initial.revision + 1,
      status: 'selecting',
      error: null,
      updatedAt: new Date().toISOString(),
    };
    this.persistAndPublish(chatId, selectingState, targetSourceId ?? 'selecting');

    const signal = AbortSignal.any([
      opts.controller.signal,
      this.options.signal,
      AbortSignal.timeout(Math.min(modelTimeoutMs(model), 60_000)),
    ]);

    try {
      const directorPrompt = buildBgmDirectorPrompt({
        scenes,
        currentTrack: initial.currentTrack,
        currentMood: initial.mood,
        currentReason: initial.reason,
        turnsSinceChange: initial.turnsSinceChange,
        minTurnsBetweenAutoChanges: settings.minTurnsBetweenAutoChanges,
        vocalMode: settings.vocalMode,
        force: opts.force,
      });

      const directorResult = await this.runModelCall(
        chatId,
        model,
        connection,
        { ...directorPrompt, maxOutputTokens: 768 },
        signal
      );
      if (directorResult.status !== 'completed' || !directorResult.text.trim()) {
        throw new ProviderContractError('BGM_DIRECTOR_FAILED');
      }

      const decision = parseBgmDirectorResponse(directorResult.text, settings.vocalMode);
      if (!decision) {
        throw new ProviderContractError('BGM_DIRECTOR_PARSE_FAILED');
      }

      const now = new Date().toISOString();
      const latest = readChatBgmState(this.store.db, chatId);

      if (decision.action === 'keep' && latest.currentTrack && !opts.force) {
        const kept: ChatBgmState = {
          ...latest,
          revision: latest.revision + 1,
          status: 'playing',
          sourceId: targetSourceId,
          turnsSinceChange: latest.turnsSinceChange + 1,
          reason: decision.reason ?? latest.reason,
          error: null,
          updatedAt: now,
        };
        return this.persistAndPublish(chatId, kept, targetSourceId ?? 'keep');
      }

      if (decision.action === 'silence') {
        const silent: ChatBgmState = {
          ...latest,
          revision: latest.revision + 1,
          status: 'silent',
          locked: false,
          sourceId: targetSourceId,
          turnsSinceChange: 0,
          currentTrack: null,
          candidates: [],
          mood: '정적',
          reason: decision.reason,
          error: null,
          updatedAt: now,
        };
        return this.persistAndPublish(chatId, silent, targetSourceId ?? 'silence');
      }

      const brief: BgmMoodBrief =
        decision.action === 'change'
          ? decision.brief
          : {
              mood: latest.mood || 'ambient',
              reason: decision.reason || '장면 분위기에 맞춘 새로운 선곡',
              genre: 'cinematic',
              tempo: 'medium',
              vocal: settings.vocalMode,
              jamendoTags: ['ambient', 'cinematic'],
              youtubeQueries: [`${latest.mood || 'cinematic ambient'} bgm instrumental`],
            };

      const blocked = blockedTrackKeySet(bgmSettings(this.store.db));
      let candidates: BgmTrack[] = [];
      let lastProviderError: string | null = null;

      for (const provider of providerOrder) {
        const credential = creds[provider];
        if (!credential) continue;
        const cacheKey = buildSearchCacheKey(provider, brief, settings.vocalMode);
        let fetched = readCachedBgmSearch(this.store.db, cacheKey);
        if (!fetched) {
          try {
            fetched = this.options.searchProvider
              ? await this.options.searchProvider({
                  provider,
                  credential,
                  brief,
                  vocalMode: settings.vocalMode,
                  signal,
                })
              : await searchBgmProvider(
                  {
                    provider,
                    credential,
                    brief,
                    vocalMode: settings.vocalMode,
                    signal,
                  },
                  this.options.fetchImpl
                );
            if (fetched.length > 0) {
              storeCachedBgmSearch(this.store.db, cacheKey, fetched);
            }
          } catch (error) {
            lastProviderError = error instanceof Error ? error.message : 'BGM_PROVIDER_ERROR';
            continue;
          }
        }
        const usable = fetched.filter((track) => !blocked.has(track.key));
        if (usable.length > 0) {
          candidates = usable.slice(0, BGM_MAX_CANDIDATES);
          break;
        }
      }

      if (candidates.length === 0) {
        const failed: ChatBgmState = {
          ...latest,
          revision: latest.revision + 1,
          status: latest.currentTrack ? 'playing' : 'error',
          sourceId: targetSourceId,
          error: lastProviderError ?? 'BGM_NO_TRACKS_FOUND',
          updatedAt: now,
        };
        return this.persistAndPublish(chatId, failed, targetSourceId ?? 'empty');
      }

      // If forcing a fresh pick and we have alternatives, avoid sticking on the exact same song first.
      if (opts.force && latest.currentTrack && candidates.length > 1) {
        const currentKey = latest.currentTrack.key;
        const others = candidates.filter((track) => track.key !== currentKey);
        const same = candidates.filter((track) => track.key === currentKey);
        if (others.length > 0) candidates = [...others, ...same];
      }

      let finalReason = brief.reason;
      if (candidates.length >= 2 && !signal.aborted) {
        try {
          const rerankPrompt = buildBgmRerankPrompt({
            brief,
            candidates,
            latestPassage: scenes.at(-1)?.text ?? '',
          });
          const rerankResult = await this.runModelCall(
            chatId,
            model,
            connection,
            { ...rerankPrompt, maxOutputTokens: 320 },
            signal
          );
          if (rerankResult.status === 'completed' && rerankResult.text.trim()) {
            const rerank = parseBgmRerankResponse(rerankResult.text, candidates.length);
            if (rerank && rerank.rankedIndices.length > 0) {
              const ordered: BgmTrack[] = [];
              const used = new Set<number>();
              for (const idx of rerank.rankedIndices) {
                if (used.has(idx)) continue;
                used.add(idx);
                ordered.push(candidates[idx]!);
              }
              for (let i = 0; i < candidates.length; i++) {
                if (!used.has(i)) ordered.push(candidates[i]!);
              }
              candidates = ordered;
              if (rerank.reason) finalReason = rerank.reason;
            }
          }
        } catch {
          // Rerank is an enhancement; fall back gracefully to fetched candidate order.
        }
      }

      const fresh = readChatBgmState(this.store.db, chatId);
      const nextState: ChatBgmState = {
        ...fresh,
        revision: fresh.revision + 1,
        status: 'playing',
        locked: opts.force ? false : fresh.locked,
        sourceId: targetSourceId,
        turnsSinceChange: 0,
        currentTrack: candidates[0]!,
        candidates,
        mood: brief.mood,
        reason: finalReason,
        error: null,
        updatedAt: new Date().toISOString(),
      };
      return this.persistAndPublish(chatId, nextState, targetSourceId ?? 'selected');
    } catch (error) {
      if (signal.aborted) return readChatBgmState(this.store.db, chatId);
      const latest = readChatBgmState(this.store.db, chatId);
      const code =
        error instanceof AppError || error instanceof ProviderContractError
          ? error.code
          : error instanceof Error
            ? error.message
            : 'BGM_SELECTION_FAILED';
      const errored: ChatBgmState = {
        ...latest,
        revision: latest.revision + 1,
        status: latest.currentTrack ? 'playing' : 'error',
        error: code,
        updatedAt: new Date().toISOString(),
      };
      this.persistAndPublish(chatId, errored, targetSourceId ?? 'error');
      throw error;
    }
  }

  updateChatState(chatId: string, patch: Omit<UpdateChatBgmState, 'chatId'>): ChatBgmState {
    this.store.chat(chatId);
    const current = readChatBgmState(this.store.db, chatId);
    if (patch.expectedRevision !== undefined && current.revision !== patch.expectedRevision) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }
    let nextTrack = current.currentTrack;
    let nextStatus = current.status;
    let nextCandidates = current.candidates;

    if (patch.clearTrack) {
      nextTrack = null;
      nextStatus = 'silent';
    } else if (patch.currentTrackKey !== undefined) {
      if (patch.currentTrackKey === null) {
        nextTrack = null;
        nextStatus = 'silent';
      } else {
        const picked = current.candidates.find((track) => track.key === patch.currentTrackKey);
        if (!picked) throw new AppError(404, 'BGM_CANDIDATE_NOT_FOUND');
        nextTrack = picked;
        nextStatus = 'playing';
      }
    }

    const blocked = blockedTrackKeySet(bgmSettings(this.store.db));
    nextCandidates = nextCandidates.filter((track) => !blocked.has(track.key));

    const updated: ChatBgmState = {
      ...current,
      revision: current.revision + 1,
      status: nextStatus,
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
      providerOverride:
        patch.providerOverride !== undefined ? patch.providerOverride : current.providerOverride,
      locked: patch.locked !== undefined ? patch.locked : current.locked,
      currentTrack: nextTrack,
      candidates: nextCandidates,
      error: null,
      updatedAt: new Date().toISOString(),
    };
    return this.persistAndPublish(chatId, updated, 'manual');
  }

  advanceCandidate(chatId: string, input: Omit<AdvanceChatBgm, 'chatId'>): ChatBgmState {
    this.store.chat(chatId);
    const current = readChatBgmState(this.store.db, chatId);
    const previousTrack = current.currentTrack;

    if (input.blockCurrent && previousTrack) {
      blockBgmTrack(this.store, this.options.credentials, {
        provider: previousTrack.provider,
        trackId: previousTrack.trackId,
        title: previousTrack.title,
        artist: previousTrack.artist,
      });
    }

    const blocked = blockedTrackKeySet(bgmSettings(this.store.db));
    const remaining = current.candidates.filter((track) => !blocked.has(track.key));
    let nextTrack: BgmTrack | null = null;
    if (remaining.length > 0) {
      if (!previousTrack) {
        nextTrack = remaining[0]!;
      } else {
        const idx = remaining.findIndex((track) => track.key === previousTrack.key);
        if (idx >= 0) {
          nextTrack = remaining[(idx + 1) % remaining.length]!;
        } else {
          nextTrack = remaining[0]!;
        }
      }
    }

    const nextState: ChatBgmState = {
      ...current,
      revision: current.revision + 1,
      status: nextTrack ? 'playing' : 'silent',
      currentTrack: nextTrack,
      candidates: remaining,
      error: null,
      updatedAt: new Date().toISOString(),
    };
    return this.persistAndPublish(chatId, nextState, 'advance');
  }
}
