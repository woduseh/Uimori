export const VERTEX_LOCATION_CHOICES = ['global', 'us', 'eu'] as const;

export function isVertexInteractionsLocation(
  location: string
): location is (typeof VERTEX_LOCATION_CHOICES)[number] {
  return location === 'global' || location === 'us' || location === 'eu';
}

export function vertexLocationOptions(current: string): string[] {
  const locations: string[] = [...VERTEX_LOCATION_CHOICES];
  if (!locations.includes(current)) locations.push(current);
  return locations;
}

const PROJECT = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]+)$/u;
const REGION = /^[a-z]+(?:-[a-z]+)+[0-9]{1,2}$/u;
const PATH = /^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/google\/models\/?$/u;

export type VertexEndpoint = { projectId: string; location: string };

export function isVertexLocation(location: string): boolean {
  return isVertexInteractionsLocation(location) || (location.length <= 40 && REGION.test(location));
}

function vertexHost(location: string): string {
  if (location === 'global') return 'aiplatform.googleapis.com';
  if (location === 'us' || location === 'eu') return `aiplatform.${location}.rep.googleapis.com`;
  return `${location}-aiplatform.googleapis.com`;
}

export function vertexModelsEndpoint(projectId: string, location: string): string {
  return `https://${vertexHost(location)}/v1/projects/${projectId}/locations/${location}/publishers/google/models`;
}

// https://docs.cloud.google.com/gemini-enterprise-agent-platform (2026-12-08) and @google/genai 3.7.0:
// Vertex AI Interactions API defaults to v1beta1 and supports global, us, and eu endpoints only.
export function vertexInteractionsEndpoint(projectId: string, location: string): string {
  if (!isVertexInteractionsLocation(location))
    throw new Error('VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED');
  return `https://${vertexHost(location)}/v1beta1/projects/${projectId}/locations/${location}/interactions`;
}

export function vertexDeferredInteractionsEndpoint(projectId: string, location: string): string {
  if (location !== 'global') throw new Error('VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED');
  return `https://aiplatform.googleapis.com/v1beta1/projects/${projectId}/locations/global/interactions`;
}

export function parseVertexEndpoint(value: string): VertexEndpoint | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (url.search || url.hash) return null;
  const match = PATH.exec(url.pathname);
  if (!match) return null;
  const [, projectId, location] = match;
  if (!PROJECT.test(projectId) || !isVertexLocation(location)) return null;
  if (url.hostname !== vertexHost(location)) return null;
  return { projectId, location };
}

export function sameVertexProject(saved: string, candidate: string): boolean {
  const a = parseVertexEndpoint(saved),
    b = parseVertexEndpoint(candidate);
  return a !== null && b !== null && a.projectId === b.projectId;
}
