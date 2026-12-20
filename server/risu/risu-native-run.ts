import { createHash } from 'node:crypto';
import { assetGuidancePhiId, excludedAssetGuidanceSet } from '../../core/bot-assets.js';
import { isNativePromptProgram } from '../../core/creative-preset.js';
import { resolveEffectiveMainPreset } from '../library/effective-main-preset.js';
import type { RunSnapshot } from '../../core/types.js';
import { nativeRisuFieldKey } from '../../core/risu-native-execution.js';
import { validateChatVariableValues } from '../../core/chat-variables.js';
import {
  nativeRisuContext,
  nativeRisuPackages,
  nativeRisuSessionKey,
} from './risu-native-context.js';
import { executeRisuNative, type NativeRisuExecutionOptions } from './risu-native-runtime.js';
import { prepareNativeRisuText } from './risu-native-prepare.js';
import { processNativeRisuText } from './risu-native-render.js';
import { prepareNativeRisuPreset, nativeRisuPresetPending } from './risu-native-preset.js';
import type { NativeRisuMessage } from '../../core/risu-native-execution.js';
import type { RisuContent } from '../../core/risu-content.js';
import { projectVisibleLogicalHistory } from '../../core/narrative-visibility.js';
import { packageIdentityFromProfile } from '../../core/package-identity.js';
import { nativeExampleMessages } from '../../core/risu-native-messages.js';

export function validateNativeImageMessageIdentity(
  snapshot: RunSnapshot,
  messages: NativeRisuMessage[]
) {
  const history =
    snapshot.nativeRisuExecution?.history ??
    projectVisibleLogicalHistory(snapshot, snapshot.logicalHistory ?? []);
  const owners = new Set(
    history.filter((message) => message.requestImages?.length).map((message) => message.id)
  );
  if (snapshot.requestImages?.length && snapshot.nativeRisuExecution?.requestPresent !== false)
    owners.add('current-input');
  if (!owners.size) return;
  const known = new Set([
    ...history.map((message) => message.id),
    'current-input',
    'current-output',
  ]);
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.id) {
      if (ids.has(message.id)) throw new Error('RISU_NATIVE_REQUEST_IMAGE_IDENTITY');
      ids.add(message.id);
      if (owners.has(message.id) && message.role !== 'user')
        throw new Error('RISU_NATIVE_REQUEST_IMAGE_IDENTITY');
    }
  }
  if (
    [...owners].some((id) => !ids.has(id)) &&
    messages.some((message) => !message.id || !known.has(message.id))
  )
    throw new Error('RISU_NATIVE_REQUEST_IMAGE_IDENTITY');
}

function exampleFields(snapshot: RunSnapshot, pkg: RisuContent) {
  const identity = packageIdentityFromProfile(snapshot.profile!);
  const text = String(pkg.nativeRisu?.card.mes_example ?? '');
  return Object.fromEntries(
    nativeExampleMessages(text, identity.bot.name, identity.user.name).map((message, index) => [
      `example:${index}`,
      message.text,
    ])
  );
}

export function nativeHistoryRevision(
  before: NativeRisuMessage[],
  after: NativeRisuMessage[],
  revision?: string
) {
  const semantic = (messages: NativeRisuMessage[]) =>
    messages
      .filter((entry) => !['current-input', 'current-output'].includes(entry.id ?? ''))
      .map(({ id, role, data }) => ({ id, role, data }));
  const left = JSON.stringify(semantic(before)),
    right = JSON.stringify(semantic(after));
  return left === right
    ? revision
    : createHash('sha256')
        .update(JSON.stringify({ previous: revision ?? null, before: left, after: right }))
        .digest('hex');
}

export const nativeRisuPending = (snapshot: RunSnapshot) => {
  const mainProgram = snapshot.profile?.promptPresets?.main?.program;
  return (
    (nativeRisuPackages(snapshot).length > 0 ||
      (!!mainProgram && !isNativePromptProgram(mainProgram) && !!mainProgram.nativeRisuPreset)) &&
    !snapshot.nativeRisuExecution
  );
};

export async function prepareNativeRisuRun(
  snapshot: RunSnapshot,
  options: NativeRisuExecutionOptions & { preview?: boolean } = {}
): Promise<RunSnapshot> {
  if (!nativeRisuPending(snapshot))
    return nativeRisuPresetPending(snapshot) ? prepareNativeRisuPreset(snapshot) : snapshot;
  const context = nativeRisuContext(snapshot)!;
  const execution = {
    ...options,
    sessionKey: options.sessionKey ?? nativeRisuSessionKey(snapshot),
  };
  let variables = context.variables;
  let messages = context.messages;
  const issues: string[] = [];
  if (options.preview) issues.push('RISU_NATIVE_PREVIEW_CALLBACKS_DEFERRED');
  const invoke = async (event: 'input' | 'editInput' | 'start', text?: string) => {
    if (options.preview) return { text };
    const result = await executeRisuNative(
      { ...context, variables, messages, event, ...(text !== undefined ? { text } : {}) },
      execution
    );
    variables = result.variables;
    messages = result.messages;
    issues.push(...result.warnings);
    if (result.effects.stopChat) throw new Error('RISU_NATIVE_STOP_SENDING');
    return result;
  };
  // https://github.com/kwaroran/RisuAI/blob/cad8595aa39620df4246f56918f0962c2aa0263a/src/lib/ChatScreens/DefaultChatScreen.svelte#L186-L196 (2026-11-20):
  // Risu runs the `input` trigger on the current chat, then pushes the user message, processed by
  // the `editinput` scripts, onto it.
  await invoke('input');
  const input = await invoke('editInput', snapshot.request);
  const edited = await processNativeRisuText({
    native: context.native,
    text: input.text ?? snapshot.request,
    context: { ...context, variables, messages, messageIndex: messages.length },
    mode: 'editinput',
  });
  variables = edited.variables;
  issues.push(...edited.issues);
  messages.push({ id: 'current-input', role: 'user', data: edited.text });
  await invoke('start');
  validateNativeImageMessageIdentity(snapshot, messages);
  const evaluateCardGlobalNote = isNativePromptProgram(
    resolveEffectiveMainPreset(snapshot)?.program
  );
  const fieldPlan: { key: string; fields: Record<string, string> }[] = [];
  for (const { attachment, pkg } of nativeRisuPackages(snapshot)) {
    const excludePhi =
      attachment.role === 'bot' &&
      excludedAssetGuidanceSet(snapshot.settings).has(assetGuidancePhiId(pkg.id));
    const rawPhi =
      evaluateCardGlobalNote &&
      attachment.role === 'bot' &&
      !excludePhi &&
      typeof pkg.nativeRisu?.card.post_history_instructions === 'string'
        ? pkg.nativeRisu.card.post_history_instructions.replace(/\{\{original\}\}/giu, '')
        : '';
    const authored = {
      body: pkg.body ?? '',
      ...(attachment.role === 'bot' ? exampleFields(snapshot, pkg) : {}),
      ...(rawPhi.trim() ? { globalNote: rawPhi } : {}),
      ...Object.fromEntries(pkg.lore.map((entry) => [`lore:${entry.id}`, entry.text])),
    };
    fieldPlan.push({ key: nativeRisuFieldKey(attachment), fields: authored });
  }
  const visibleLogical = projectVisibleLogicalHistory(snapshot, snapshot.logicalHistory ?? []);
  const original = new Map(visibleLogical.map((message) => [message.id, message]));
  const history: NonNullable<RunSnapshot['logicalHistory']> = [];
  const greeting = visibleLogical.find((entry) => entry.sourceKind === 'authored-start');
  const processed = await prepareNativeRisuText(
    {
      native: context.native,
      context: { ...context, variables, messages },
      fields: fieldPlan,
      greeting: greeting?.text,
    },
    options.signal
  );
  const fields = processed.fields;
  variables = processed.variables;
  issues.push(...processed.issues);
  if (greeting) {
    history.push({ ...greeting, text: processed.greeting! });
  }
  let request = '';
  for (const [index, message] of messages.entries()) {
    if (message.id === 'current-input') {
      request = processed.texts[index];
      continue;
    }
    const prior = message.id ? original.get(message.id) : undefined;
    history.push({
      ...prior,
      id: message.id ?? `native-input:${index}`,
      role: message.role === 'char' ? 'assistant' : 'user',
      text: processed.texts[index],
      ...(message.role !== 'user' ? { requestImages: undefined } : {}),
    });
  }
  validateChatVariableValues(variables);
  const historyRevision = nativeHistoryRevision(
    context.messages,
    messages,
    snapshot.nativeRisuHistoryRevision
  );
  const prepared = {
    ...snapshot,
    nativeRisuExecution: {
      version: 2 as const,
      beforeVariableRevision: snapshot.profile?.variableState?.revision ?? 0,
      variables,
      fields,
      request,
      requestPresent: messages.some((message) => message.id === 'current-input'),
      history,
      messages,
      issues: [...new Set(issues)],
      historyRevision,
      inputHistoryRevision: historyRevision,
    },
  };
  delete prepared.promptCompilation;
  const result = await prepareNativeRisuPreset(prepared);
  if (result.nativeRisuPresetProgram)
    result.nativeRisuExecution!.variables = result.nativeRisuPresetProgram.variables;
  return result;
}

export async function prepareNativeRisuOutput(
  snapshot: RunSnapshot,
  text: string,
  options: NativeRisuExecutionOptions = {}
): Promise<RunSnapshot> {
  const receipt = snapshot.nativeRisuExecution;
  if (!receipt) return snapshot;
  if (receipt.output) return snapshot;
  const context = nativeRisuContext(snapshot)!;
  const execution = {
    ...options,
    sessionKey: options.sessionKey ?? nativeRisuSessionKey(snapshot),
  };
  const messages = [
    ...receipt.messages,
    { id: 'current-output', role: 'char' as const, data: text },
  ];
  const edited = await executeRisuNative(
    {
      ...context,
      variables: receipt.variables,
      messages,
      event: 'editOutput',
      text,
      meta: { index: messages.length - 1 },
    },
    execution
  );
  const processed = await processNativeRisuText({
    native: context.native,
    text: edited.text ?? text,
    context: {
      ...context,
      messages: edited.messages,
      variables: edited.variables,
      messageIndex: messages.length - 1,
    },
    mode: 'editoutput',
  });
  const outputMessages = edited.messages;
  const current = outputMessages.find((message) => message.id === 'current-output');
  if (current) current.data = processed.text;
  const output = await executeRisuNative(
    { ...context, variables: processed.variables, messages: outputMessages, event: 'output' },
    execution
  );
  validateNativeImageMessageIdentity(snapshot, output.messages);
  validateChatVariableValues(output.variables);
  const value = output.messages.find((message) => message.id === 'current-output')?.data ?? '';
  return {
    ...snapshot,
    nativeRisuExecution: {
      ...receipt,
      historyRevision: nativeHistoryRevision(
        receipt.messages,
        output.messages,
        receipt.historyRevision
      ),
      output: { text: value, variables: output.variables, messages: output.messages },
      issues: [
        ...new Set([
          ...receipt.issues,
          ...edited.warnings,
          ...processed.issues,
          ...output.warnings,
        ]),
      ],
    },
  };
}
