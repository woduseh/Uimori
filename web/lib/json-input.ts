import { tryParseJson } from './json.js';
import { UiError } from './ui-error.js';

type InvalidJson = string | string;

const unreadable = Symbol('unreadable JSON');

function invalidJson(invalid: InvalidJson) {
  return new UiError(typeof invalid === 'string' ? invalid : invalid);
}

export function parseJsonInput(
  text: string,
  invalid: InvalidJson = 'JSON 문법이 올바르지 않아요. 괄호, 쉼표와 따옴표를 확인해 주세요.'
): unknown {
  const value = tryParseJson(text, unreadable);
  if (value === unreadable) throw invalidJson(invalid);
  return value;
}

export async function readJsonFile(
  file: Blob,
  invalid: InvalidJson = 'JSON 문법이 올바르지 않아요. 괄호, 쉼표와 따옴표를 확인해 주세요.'
): Promise<unknown> {
  const text = await file.text().catch(() => {
    throw invalidJson(invalid);
  });
  return parseJsonInput(text, invalid);
}
