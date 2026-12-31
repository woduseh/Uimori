export type TranslationFailureDiagnostic = {
  stage: 'preparation' | 'translation' | 'translation-refusal';
  code: string;
  attemptId?: string;
  blockId?: string;
  slotName?: string;
  failureLabel?: string;
};
