import { analyzeCbs } from './cbs-analysis.js';
import type { RunSnapshot } from './types.js';

const DYNAMIC_CBS_FUNCTIONS = new Set([
  'getvar',
  'setvar',
  'addvar',
  'setdefaultvar',
  'chatindex',
  'isfirstmsg',
  'isfirstmessage',
  'lastmessage',
  'lastmessageid',
  'lastmessageindex',
  'previouscharchat',
  'lastcharmessage',
  'previoususerchat',
  'lastusermessage',
  'previouschatlog',
  'userhistory',
  'usermessages',
  'charhistory',
  'charmessages',
  'history',
  'messages',
  'authornote',
  'triggerid',
  'time',
  'date',
  'datetimeformat',
  'isotime',
  'isodate',
  'unixtime',
  'messagetime',
  'messagedate',
  'messageunixtimearray',
  'messageidleduration',
  'idleduration',
  'random',
  'randint',
  'dice',
  'roll',
  'pick',
  'rollp',
  'rollpick',
]);

export function hasDynamicCbs(text: string): boolean {
  if (!text.includes('{{')) return false;
  const analysis = analyzeCbs(text);
  if (
    analysis.references.some(
      (ref) => ref.scope === 'chat' && analysis.calls[ref.call]?.context !== 'inert'
    )
  )
    return true;
  return analysis.calls.some((call) => {
    if (call.context === 'inert') return false;
    if (
      (call.kind === 'call' || call.kind === 'math') &&
      DYNAMIC_CBS_FUNCTIONS.has(call.normalizedName)
    )
      return true;
    if (call.kind === 'block-open' && call.normalizedName === '#when') {
      return call.arguments.some((arg) => {
        const word = text.slice(arg.from, arg.to);
        return word === 'var' || word === 'vis' || word === 'visnot';
      });
    }
    return false;
  });
}

export function dynamicPinnedLoreIds(snapshot: RunSnapshot): Set<string> {
  const ids = new Set<string>();
  const profile = snapshot.profile;
  if (!profile?.packageAttachments?.length || !profile.packages?.length) return ids;
  for (const attachment of profile.packageAttachments) {
    const stored = profile.packages.find(
      (pkg) => pkg.id === attachment.id && pkg.revision === attachment.revision
    );
    if (!stored) continue;
    const prefix = `package:${stored.id}:${attachment.role}:lore:`;
    for (const entry of stored.lore) {
      if (hasDynamicCbs(entry.text)) ids.add(`${prefix}${entry.id}`);
    }
  }
  return ids;
}
