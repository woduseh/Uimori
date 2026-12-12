import type { Locator, Page, TestInfo } from '@playwright/test';

export const visualReview = process.env.UIMORI_VISUAL_REVIEW === '1';

export async function captureThemes(
  target: Page | Locator,
  info: TestInfo,
  name: string,
  restore?: 'light'
) {
  const page = 'viewportSize' in target ? target : target.page();
  const setTheme = (theme: 'light' | 'dark') =>
    page.evaluate((next) => {
      document.documentElement.dataset.theme = next;
    }, theme);
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(theme);
    await target.screenshot({ path: info.outputPath(`${name}-${theme}.png`) });
  }
  if (restore) await setTheme(restore);
}
