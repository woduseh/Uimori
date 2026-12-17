export const SUMMARY_LENGTH_VALUES = ['auto', 2048, 4096, 8192, 16384, 24576, 32768] as const;
export type SummaryLength = (typeof SUMMARY_LENGTH_VALUES)[number];
export type SummaryLengthSettings = { conversation: SummaryLength; helper: SummaryLength };
export const DEFAULT_SUMMARY_LENGTH: SummaryLengthSettings = {
  conversation: 'auto',
  helper: 'auto',
};
export function summaryLengthLimit(
  purpose: 'conversation' | 'helper' | 'tool-results',
  setting?: SummaryLength
): number {
  if (purpose === 'tool-results') return 4096;
  if (setting === undefined) return 2048;
  if (setting === 'auto') return 24576;
  return setting;
}
