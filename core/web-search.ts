import type { WebSearchSummary } from '#contracts';
import type { ModelSnapshot, ProfileSnapshot, ProviderProtocol } from './product.js';
import type { Json, ProviderRequest } from './transport.js';
import type { ToolEvent } from './types.js';

export const WEB_SEARCH_TOOL_NAME = 'web.search';

export type ProviderWebSearch = {
  performed: boolean;
  sources: { url: string; title: string }[];
  queries?: string[];
};

export function webSearchAllowed(request: Pick<ProviderRequest, 'role' | 'input'>): boolean {
  return request.role === 'main' && request.input?.controls?.purpose === 'web-search';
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
            ? citation.title.trim()
            : url.hostname,
      },
    ];
  });
}

export function webSearchSummary(event: ToolEvent): WebSearchSummary | null {
  if (event.name !== WEB_SEARCH_TOOL_NAME || event.denied) return null;
  const result =
    event.result && typeof event.result === 'object' && !Array.isArray(event.result)
      ? (event.result as Record<string, unknown>)
      : {};
  const query =
    typeof result.query === 'string' && result.query.trim() ? result.query : event.args?.query;
  const queries = new Set<string>();
  for (const value of [query, ...(Array.isArray(result.queries) ? result.queries : [])]) {
    if (typeof value === 'string' && value.trim()) queries.add(value.trim());
  }
  const sources = webSearchSources(Array.isArray(result.sources) ? result.sources : []);
  const skipped = typeof result.error === 'string' && result.error.trim().length > 0;
  return queries.size || sources.length || skipped
    ? { queries: [...queries], sources, ...(skipped && { skipped: true }) }
    : null;
}

const GEMINI_SEARCH_MODEL_RE = /^gemini-[234](?:\.[0-9]+)?-[a-z0-9.-]+$/iu;

export function webSearchCapability(protocol: ProviderProtocol, modelId = '') {
  const normalizedGeminiId = modelId.replace(/^models\//u, '');
  if (
    (protocol === 'google-gemini-v1' || protocol === 'vertex-gemini-v1') &&
    (!normalizedGeminiId || GEMINI_SEARCH_MODEL_RE.test(normalizedGeminiId))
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

export function resolveMainWebSearchTarget(
  profile?: Pick<
    ProfileSnapshot,
    'models' | 'selectionRevisionModel' | 'auxiliaryModel' | 'contextModel'
  > & {
    helperModel?: ModelSnapshot;
  }
): ModelSnapshot | undefined {
  for (const candidate of [
    profile?.models?.main,
    profile?.selectionRevisionModel ?? profile?.helperModel,
    profile?.auxiliaryModel ?? profile?.contextModel,
  ]) {
    if (!candidate || candidate.enabled === false || !candidate.connection.enabled) continue;
    if (webSearchCapability(candidate.connection.protocol, candidate.modelId).supported) {
      return candidate;
    }
  }
  return undefined;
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
