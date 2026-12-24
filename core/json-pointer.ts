/**
 * RFC 6901 JSON Pointer segment encoding/decoding helpers shared across MCP tools,
 * resource editing, and illustration research paths.
 */
export function encodeJsonPointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

export function decodeJsonPointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

export function formatJsonPointer(...segments: readonly string[]): string {
  if (segments.length === 0) return '';
  return `/${segments.map(encodeJsonPointerSegment).join('/')}`;
}
