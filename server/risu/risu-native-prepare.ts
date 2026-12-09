import { createNativeRisuCbs, evaluateNativeRisuFieldsWithCbs } from './risu-native-cbs.js';
import {
  compileNativeRisuRegexPlan,
  processNativeRisuTextWithPlan,
  type NativeRisuTextInput,
} from './risu-native-render.js';
import { runNativeRisuWorker } from './risu-native-worker.js';

type PreparationInput = Pick<NativeRisuTextInput, 'native' | 'context'> & {
  fields: { key: string; fields: Record<string, string> }[];
  greeting?: string;
};

export function prepareNativeRisuTextInWorker(input: PreparationInput) {
  const variables = { ...input.context.variables };
  const issues: string[] = [];
  const cbs = createNativeRisuCbs({
    ...input.context,
    native: input.native,
    variables,
  });
  let cbsIssueCursor = 0;
  const flushCbsIssues = () => {
    while (cbsIssueCursor < cbs.issues.length) issues.push(cbs.issues[cbsIssueCursor++]);
  };
  const fields: Record<string, Record<string, string>> = {};
  for (const entry of input.fields) {
    fields[entry.key] = evaluateNativeRisuFieldsWithCbs(cbs, entry.fields);
    flushCbsIssues();
  }
  const plan = compileNativeRisuRegexPlan(input.native, 'editprocess');
  const process = (text: string, messageIndex: number) => {
    const result = processNativeRisuTextWithPlan({
      text,
      mode: 'editprocess',
      cbs,
      plan,
      messageIndex,
      issues,
    });
    flushCbsIssues();
    return result.text;
  };
  const greeting = input.greeting === undefined ? undefined : process(input.greeting, -1);
  const texts = (input.context.messages ?? []).map((message, index) =>
    process(message.data, index)
  );
  return { fields, greeting, texts, variables, issues: [...new Set(issues)] };
}

export function prepareNativeRisuText(
  input: PreparationInput,
  signal?: AbortSignal,
  timeoutMs = 15_000
) {
  return runNativeRisuWorker<ReturnType<typeof prepareNativeRisuTextInWorker>>(
    new URL('./risu-native-prepare.js', import.meta.url),
    'prepareNativeRisuTextInWorker',
    input,
    timeoutMs,
    signal
  );
}
