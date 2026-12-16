import { isDeepStrictEqual } from 'node:util';
import {
  database,
  expectedQueueAfterHelperChangesDrop,
  expectedTablesAfterAgentPermissionMove,
} from './probes.mjs';
import { restoredOpening, restoredOpeningConditions } from './restored-opening.mjs';
import * as v0181 from './rules/v0.18.1.mjs';

export function rulesForCommit(commit) {
  return (commit === v0181.commit ? v0181.rules : []).map((rule) => ({ ...rule, absorbed: 0 }));
}
function matchesRoute(pattern, template, url) {
  const expected = pattern.split('/'),
    params = template.split('/'),
    values = url.split('?')[0].split('/');
  return (
    expected.length === params.length &&
    expected.every((part, i) => (part === ':' ? params[i] === ':' : part === values[i]))
  );
}
function matchesValue(value, expected) {
  if (!expected || typeof expected !== 'object') return value === expected;
  switch (expected.type) {
    case 'array':
      return Array.isArray(value);
    case 'strings':
      return Array.isArray(value) && value.every((v) => typeof v === 'string');
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:
      return typeof value === expected.type;
  }
}
function matchesPath(path, segments) {
  const parts = path.split('.');
  return (
    parts.length === segments.length &&
    parts.every((part, i) =>
      part === '*'
        ? typeof segments[i] === 'number'
        : /^\d+$/u.test(part)
          ? segments[i] === Number(part)
          : part === segments[i]
    )
  );
}
const EMPTY_TABLE_DIGEST = {
  rows: 0,
  sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
};
const V26_NARRATIVE_TABLES = [
  'narrative_entities',
  'narrative_relations',
  'narrative_voice_seeds',
  'narrative_epistemics',
  'narrative_epistemic_holders',
  'narrative_ledger_events',
  'chat_turn_frame',
];

function eligible(rule, a, b, url, file, oldBackup) {
  if (!rule.when) return true;
  if (rule.when === 'v26-narrative-tables-empty')
    return (
      Boolean(a.body) &&
      Boolean(b.body) &&
      V26_NARRATIVE_TABLES.every(
        (table) =>
          a.body[table] === undefined && isDeepStrictEqual(b.body[table], EMPTY_TABLE_DIGEST)
      )
    );
  if (rule.when === 'helper-baseline-queue')
    return (
      Boolean(oldBackup) &&
      Boolean(a.body?.helper_changes) &&
      b.body?.helper_changes === undefined &&
      isDeepStrictEqual(
        b.body.image_cleanup_candidates,
        expectedQueueAfterHelperChangesDrop(oldBackup)
      )
    );
  if (rule.when === 'agent-permissions-moved') {
    if (
      !oldBackup ||
      !a.body?.prompt_workspace ||
      isDeepStrictEqual(a.body.prompt_workspace, b.body?.prompt_workspace)
    )
      return false;
    const expected = expectedTablesAfterAgentPermissionMove(oldBackup);
    return (
      isDeepStrictEqual(b.body.prompt_workspace, expected.prompt_workspace) &&
      isDeepStrictEqual(b.body.app_metadata, expected.app_metadata)
    );
  }
  if (rule.when === 'scene-detail-refusal')
    return (
      isDeepStrictEqual(a.body, { error: 'Scene invocation not found' }) &&
      isDeepStrictEqual(b.body, { code: 'LIBRARY_ITEM_DELETED' })
    );
  if (rule.when === 'deleted-refusal')
    return a.body.error === 'Library item not found' && b.body.code === 'LIBRARY_ITEM_DELETED';
  const id = decodeURIComponent(url.split('/').at(rule.when === 'hidden-content' ? -1 : -2));
  if (Object.hasOwn(restoredOpeningConditions, rule.when))
    return restoredOpeningConditions[rule.when](a, b, () => restoredOpening(file, id));
  if (rule.when === 'hidden-content') {
    if (b.body.code !== 'LIBRARY_ITEM_DELETED' || a.body.id !== id) return false;
    return database(file, (db) =>
      Boolean(db.prepare("SELECT 1 FROM library_hidden WHERE kind='content' AND id=?").get(id))
    );
  }
  if (rule.when === 'hidden-archive-root') {
    if (a.body.error !== 'Library item deleted' || b.body.manifest?.kind !== 'chat') return false;
    const { resources, backup } = b.body.manifest;
    return database(file, (db) => {
      const row = db
        .prepare(
          'SELECT c.title,p.body FROM chats c JOIN profiles p ON c.id=p.chat_id WHERE c.id=?'
        )
        .get(id);
      if (!row || backup?.title !== row.title) return false;
      const profile = JSON.parse(row.body);
      const hidden = db.prepare('SELECT 1 FROM library_hidden WHERE kind=? AND id=?');
      return resources.roots.some(({ kind, key }) => {
        const entry = (kind === 'content' ? resources.contents : resources.prompts).find(
          (x) => x.key === key
        );
        if (!entry) return false;
        const target = entry.source.id;
        const attached =
          kind === 'content'
            ? profile.packageAttachments?.some((x) => x.id === target)
            : kind === 'prompt-preset' && profile.pinned?.mainPromptPresetId === target;
        return attached && Boolean(hidden.get(kind, target));
      });
    });
  }
  throw new Error('Unknown review condition ' + rule.when);
}
export function classify(rules, template, url, a, b, diffs, file, lengths, oldBackup) {
  const applicable = rules.filter(
    (rule) =>
      isDeepStrictEqual(rule.status, [a.status, b.status]) &&
      rule.routes.some((route) => matchesRoute(route, template, url)) &&
      eligible(rule, a, b, url, file, oldBackup)
  );
  const remaining = [];
  let acceptedBody = false;
  for (const diff of diffs) {
    const rule = applicable.find(({ fields }) =>
      fields.some(
        (f) =>
          matchesPath(f.path, diff.segments) &&
          matchesValue(diff.before, f.before) &&
          matchesValue(diff.after, f.after)
      )
    );
    if (!rule) {
      remaining.push(diff);
      continue;
    }
    if (diff.segments[0] === 'body') acceptedBody = true;
    rule.absorbed++;
  }
  const derivedLength =
    acceptedBody &&
    !remaining.some((d) => d.segments[0] === 'body') &&
    remaining.find((d) => matchesPath('headers.content-length', d.segments)) &&
    [a, b].every(
      (r, i) =>
        r.headers['content-length'] === String(lengths[i]) ||
        (r.headers['content-length'] === undefined && r.headers['transfer-encoding'] === 'chunked')
    );
  return {
    remaining: derivedLength
      ? remaining.filter((d) => !matchesPath('headers.content-length', d.segments))
      : remaining,
    derivedLength: Boolean(derivedLength),
  };
}
