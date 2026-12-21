import type { ComponentProps } from 'react';
import { deferredPanel } from '../../ui/deferredPanel.js';
import type { RisuMessageSurface as RisuMessageSurfaceComponent } from './RisuMessageSurface.js';

export const RisuMessageSurface = deferredPanel<ComponentProps<typeof RisuMessageSurfaceComponent>>(
  '봇 메시지',
  async () => ({
    default: (await import('./RisuMessageSurface.js')).RisuMessageSurface,
  })
);
