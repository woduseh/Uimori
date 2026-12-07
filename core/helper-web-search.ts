import type { ProviderProtocol } from './product.js';
import type { Json, ProviderRequest } from './transport.js';

export type ProviderWebSearch = {
  performed: boolean;
  sources: { url: string; title: string }[];
  queries?: string[];
};

export function webSearchAllowed(request: Pick<ProviderRequest, 'role' | 'input'>): boolean {
  const purpose = request.input?.controls?.purpose;
  return (
    request.role === 'helper' ||
    (request.role === 'main' && (purpose === 'story-guide' || purpose === 'story-guide-cards'))
  );
}

export function storyGuideWebSearchCapability(protocol: ProviderProtocol) {
  if (protocol === 'google-gemini-v1' || protocol === 'vertex-gemini-v1')
    return { supported: true, mode: 'provider' as const };
  return helperWebSearchCapability(protocol);
}

export function webSearchSources(citations: Json[]): ProviderWebSearch['sources'] {
  const seen = new Set<string>();
  return citations.flatMap((citation) => {
    if (!citation || typeof citation !== 'object' || Array.isArray(citation)) return [];
    if (typeof citation.url !== 'string') return [];
    let url: URL;
    try {
      url = new URL(citation.url);
    } catch {
      return [];
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return [];
    if (seen.has(url.href)) return [];
    seen.add(url.href);
    return [
      {
        url: url.href,
        title:
          typeof citation.title === 'string' && citation.title.trim()
            ? citation.title
            : url.hostname,
      },
    ];
  });
}

const MAX_WEB_SEARCH_SOURCES = 32;
const MAX_WEB_SEARCH_QUERIES = 16;
const MAX_WEB_SEARCH_URL_CHARS = 8_192;
const MAX_WEB_SEARCH_TITLE_CHARS = 2_000;
const MAX_WEB_SEARCH_QUERY_CHARS = 2_000;
const MAX_WEB_SEARCH_JSON_CHARS = 98_304;

export function boundedWebSearch(value: ProviderWebSearch): ProviderWebSearch {
  const sources = webSearchSources(value.sources)
    .filter((source) => source.url.length <= MAX_WEB_SEARCH_URL_CHARS)
    .map((source) => ({
      url: source.url,
      title: source.title.slice(0, MAX_WEB_SEARCH_TITLE_CHARS),
    }))
    .slice(0, MAX_WEB_SEARCH_SOURCES);
  const queries = value.queries
    ? [
        ...new Set(
          value.queries
            .filter((query) => typeof query === 'string' && query.trim().length > 0)
            .map((query) => query.trim().slice(0, MAX_WEB_SEARCH_QUERY_CHARS))
        ),
      ].slice(0, MAX_WEB_SEARCH_QUERIES)
    : undefined;
  const result: ProviderWebSearch = {
    performed: value.performed,
    sources,
    ...(queries?.length ? { queries } : {}),
  };
  while (JSON.stringify(result).length > MAX_WEB_SEARCH_JSON_CHARS) {
    if (result.sources.length > 0) {
      result.sources.pop();
      continue;
    }
    if (result.queries && result.queries.length > 0) {
      result.queries.pop();
      if (!result.queries.length) delete result.queries;
      continue;
    }
    break;
  }
  return result;
}

export function helperWebSearchCapability(protocol: ProviderProtocol, modelId = '') {
  // https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/grounding/grounding-with-google-search (2026-12-08):
  // Gemini API / Interactions API cannot combine google_search with custom function declarations in one request.
  if (
    (protocol === 'google-gemini-v1' || protocol === 'vertex-gemini-v1') &&
    /^gemini-4-[a-z0-9-]+$/u.test(modelId)
  )
    return { supported: true, mode: 'separate' as const };
  if (protocol === 'codex-app-server-v1') return { supported: true, mode: 'live' as const };
  if (protocol === 'openai-responses-v1' || protocol === 'anthropic-messages-v1')
    return { supported: true, mode: 'provider' as const };
  return {
    supported: false,
    mode: 'unavailable' as const,
    reason: 'This adapter does not support web search together with Uimori tools.',
  };
}

export function webCitationLinks(citations: Json[]): string {
  const seen = new Set<string>();
  const links: string[] = [];
  for (const citation of citations) {
    if (!citation || typeof citation !== 'object' || Array.isArray(citation)) continue;
    if (typeof citation.url !== 'string') continue;
    let url: URL;
    try {
      url = new URL(citation.url);
    } catch {
      continue;
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const title =
      typeof citation.title === 'string' && citation.title.trim() ? citation.title : url.hostname;
    const label = title.replace(/[\\[\]<>\r\n]/gu, ' ').trim();
    const target = url.href.replace(/[<>\s]/gu, (value) => encodeURIComponent(value));
    links.push(`[${label}](<${target}>)`);
  }
  return links.length ? '\n\n' + links.join('\n') : '';
}
