import { knowledgeReadResults } from '../../core/writer-tools.js';
import type { ContextReceipt, WriterUsage } from '../../core/scene-usage.js';
import { countTextTokens } from '../../core/text-tokens.js';
import type { Json, WireRecord } from '../../core/transport.js';
import type { RunSnapshot, ToolEvent } from '../../core/types.js';

function containsText(value: Json, text: string): boolean {
  const escaped = JSON.stringify(text).slice(1, -1);
  function contains(item: Json): boolean {
    if (typeof item === 'string') return item.includes(text) || item.includes(escaped);
    if (Array.isArray(item)) return item.some(contains);
    return item !== null && typeof item === 'object' && Object.values(item).some(contains);
  }
  return contains(value);
}

export function writerToolUsage(events: readonly ToolEvent[]): WriterUsage['tools'] {
  if (!events.length) return undefined;
  const tools = {
    calls: events.length,
    denied: 0,
    searches: 0,
    reads: 0,
    entityReads: 0,
    entityItems: 0,
    entityResultTokens: 0,
    entityOnly: true,
  };
  for (const event of events) {
    if (event.denied) tools.denied++;
    if (event.name === 'knowledge.search') tools.searches++;
    if (event.name !== 'knowledge.read') {
      tools.entityOnly = false;
      continue;
    }
    tools.reads++;
    // Use resolved IDs, including short aliases. A mixed or partly denied read
    // does not establish that the entire follow-up was for entity details.
    const entities = knowledgeReadResults(event).filter((read) =>
      read.source.id.startsWith('entity:')
    );
    if (
      !entities.length ||
      !Array.isArray(event.args.ids) ||
      entities.length !== event.args.ids.length
    )
      tools.entityOnly = false;
    if (!entities.length) continue;
    tools.entityReads++;
    tools.entityItems += entities.length;
    tools.entityResultTokens += countTextTokens(JSON.stringify(event.result));
  }
  return tools;
}

export function requestReceipt(
  snapshot: RunSnapshot,
  wire: Pick<WireRecord, 'body' | 'modelId'>,
  { retry, tools }: { retry?: boolean; tools?: WriterUsage['tools'] } = {}
): ContextReceipt {
  const profile = snapshot.profile;
  const model = profile?.models.main;
  const prompt = profile?.promptPresets?.main;
  const attachment = profile?.packageAttachments?.find((item) => item.role === 'persona');
  const persona =
    attachment &&
    profile?.packages?.find(
      (item) => item.id === attachment.id && item.revision === attachment.revision
    );
  const plan = snapshot.contextPlan;
  const summary = plan?.status === 'ready' ? plan.summary : null;
  const narrative = snapshot.narrative;
  const index = narrative?.entityIndexTelemetry;
  return {
    version: 1,
    writer: {
      phase: tools ? 'tools' : retry ? 'retry' : 'initial',
      ...(tools ? { tools } : {}),
      ...(index &&
      narrative.canonEntityIndexMd &&
      containsText(wire.body, narrative.canonEntityIndexMd)
        ? { index: { ...index, workId: narrative.workId, workRevision: narrative.workRevision } }
        : {}),
    },
    model: {
      modelId: wire.modelId,
      title: model?.title ?? wire.modelId,
      ...(model ? { presetId: model.id } : {}),
    },
    prompt: prompt ? { id: prompt.id, revision: prompt.revision, title: prompt.title } : null,
    persona: attachment
      ? {
          id: attachment.id,
          revision: attachment.revision,
          title: persona?.title ?? null,
          name: persona ? (persona.identity?.name ?? persona.title) : null,
        }
      : null,
    summary: plan
      ? {
          status: summary
            ? containsText(wire.body, summary)
              ? 'included'
              : 'unverified'
            : 'absent',
          coveredSources: summary ? plan.compacted.length : 0,
        }
      : null,
    ...(snapshot.narrative?.turnFrameTelemetry &&
    snapshot.narrative.turnFrameTelemetry.totalBytes > 0
      ? { turnFrame: snapshot.narrative.turnFrameTelemetry }
      : {}),
  };
}
