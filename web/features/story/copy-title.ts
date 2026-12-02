import { copyTitle } from '../../../core/copy-title.js';

export const copiedTitle = (title: string, limit: number): string =>
  copyTitle(title, ' 사본', limit);
