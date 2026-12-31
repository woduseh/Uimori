export type TranslationFailureDiagnostic = {
  stage: 'preparation' | 'translation' | 'translation-refusal' | 'status' | 'image';
  code: string;
  attemptId?: string;
  blockId?: string;
  slotName?: string;
  failureLabel?: string;
};
