import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { gunzip, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import type { Tiktoken } from 'tiktoken/lite';
import type { Tokenizer } from '@huggingface/tokenizers';
import { TOKENIZER_PROFILES, type TokenizerProfileId } from './tokenizer-profiles.js';

const gunzipAsync = promisify(gunzip);
const require = createRequire(import.meta.url);
type Counter = { count: (text: string) => number; dispose?: () => void };
type TiktokenData = { bpe_ranks: string; special_tokens: Record<string, number>; pat_str: string };
const counters = new Map<TokenizerProfileId, Counter>();
const unavailable = new Set<TokenizerProfileId>();
const preloading = new Map<TokenizerProfileId, Promise<void>>();
const MAX_LOADED_TOKENIZERS = 3;

function tokenizersRoot(): URL {
  const source = new URL('../third_party/tokenizers/', import.meta.url);
  return existsSync(source) ? source : new URL('../../third_party/tokenizers/', import.meta.url);
}

function assetSync(profile: TokenizerProfileId, name: string): unknown {
  return JSON.parse(
    gunzipSync(readFileSync(new URL(`${profile}/${name}.gz`, tokenizersRoot()))).toString('utf8')
  );
}

async function assetAsync(profile: TokenizerProfileId, name: string): Promise<unknown> {
  const compressed = await readFile(new URL(`${profile}/${name}.gz`, tokenizersRoot()));
  const raw = await gunzipAsync(compressed);
  return JSON.parse(raw.toString('utf8'));
}

function buildTiktokenCounter(profile: TokenizerProfileId, data: TiktokenData): Counter {
  const { Tiktoken: Encoding } = require('tiktoken/lite') as typeof import('tiktoken/lite');
  const encoding: Tiktoken = new Encoding(data.bpe_ranks, data.special_tokens, data.pat_str);
  return {
    count: (text) =>
      profile === 'claude-legacy' || profile === 'kimi-k2'
        ? encoding.encode(profile === 'claude-legacy' ? text.normalize('NFKC') : text, 'all', [])
            .length
        : encoding.encode_ordinary(text).length,
    dispose: () => encoding.free(),
  };
}

function buildHfCounter(tokenizerJson: unknown, configJson: unknown): Counter {
  const { Tokenizer: Encoding } =
    require('@huggingface/tokenizers') as typeof import('@huggingface/tokenizers');
  const encoding: Tokenizer = new Encoding(
    tokenizerJson as Record<string, unknown>,
    configJson as Record<string, unknown>
  );
  return { count: (text) => encoding.encode(text, { add_special_tokens: false }).ids.length };
}

function putCounter(profile: TokenizerProfileId, loaded: Counter): Counter {
  counters.delete(profile);
  counters.set(profile, loaded);
  if (counters.size > MAX_LOADED_TOKENIZERS) {
    const oldest = counters.keys().next().value!;
    counters.get(oldest)?.dispose?.();
    counters.delete(oldest);
  }
  return loaded;
}

function loadSync(profile: TokenizerProfileId): Counter {
  if (['openai-o200k', 'openai-cl100k', 'kimi-k2', 'claude-legacy'].includes(profile)) {
    const data = (
      profile === 'openai-o200k'
        ? require('tiktoken/encoders/o200k_base.json')
        : profile === 'openai-cl100k'
          ? require('tiktoken/encoders/cl100k_base.json')
          : assetSync(profile, 'tiktoken.json')
    ) as TiktokenData;
    return buildTiktokenCounter(profile, data);
  }
  return buildHfCounter(
    assetSync(profile, 'tokenizer.json'),
    assetSync(profile, 'tokenizer_config.json')
  );
}

export function preloadLocalTokenizer(profile: TokenizerProfileId): Promise<void> {
  const family = profile === 'generic' || profile === 'grok-estimate' ? 'openai-o200k' : profile;
  if (counters.has(family) || unavailable.has(family)) return Promise.resolve();
  const existing = preloading.get(family);
  if (existing) return existing;
  const work = (async () => {
    try {
      let loaded: Counter;
      if (['openai-o200k', 'openai-cl100k', 'kimi-k2', 'claude-legacy'].includes(family)) {
        const data = (
          family === 'openai-o200k'
            ? require('tiktoken/encoders/o200k_base.json')
            : family === 'openai-cl100k'
              ? require('tiktoken/encoders/cl100k_base.json')
              : await assetAsync(family, 'tiktoken.json')
        ) as TiktokenData;
        loaded = buildTiktokenCounter(family, data);
      } else {
        const [tokenizerJson, configJson] = await Promise.all([
          assetAsync(family, 'tokenizer.json'),
          assetAsync(family, 'tokenizer_config.json'),
        ]);
        loaded = buildHfCounter(tokenizerJson, configJson);
      }
      putCounter(family, loaded);
    } catch {
      unavailable.add(family);
    } finally {
      preloading.delete(family);
    }
  })();
  preloading.set(family, work);
  return work;
}

function counter(profile: TokenizerProfileId): Counter | undefined {
  if (unavailable.has(profile)) return undefined;
  let selected = counters.get(profile);
  if (selected) counters.delete(profile);
  else {
    try {
      selected = loadSync(profile);
    } catch {
      unavailable.add(profile);
      return undefined;
    }
  }
  return putCounter(profile, selected);
}

export type TokenizerInfo = {
  requested: TokenizerProfileId;
  effective: TokenizerProfileId;
  kind: 'local' | 'approximate';
  fallback: boolean;
};

export function localTokenizer(profile: TokenizerProfileId): {
  count: Counter['count'];
  info: TokenizerInfo;
} {
  const family = profile === 'generic' || profile === 'grok-estimate' ? 'openai-o200k' : profile;
  const selected = counter(family);
  if (selected)
    return {
      count: selected.count,
      info: {
        requested: profile,
        effective: profile,
        kind: TOKENIZER_PROFILES.find((item) => item.id === profile)!.kind,
        fallback: false,
      },
    };
  const fallback = family === 'openai-o200k' ? undefined : counter('openai-o200k');
  return {
    count: fallback?.count ?? ((text) => Math.ceil(Buffer.byteLength(text, 'utf8') / 3)),
    info: { requested: profile, effective: 'generic', kind: 'approximate', fallback: true },
  };
}
