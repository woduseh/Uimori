import type { HelperScope } from '../../../core/helper.js';
import type { OutlineTarget } from '../../../core/outline.js';

export type OutlineHelperRequest = {
  key: string;
  scope: Extract<HelperScope, { kind: 'chat' }>;
  target?: OutlineTarget;
  title: string;
  text: string;
  conversationId?: string;
};
