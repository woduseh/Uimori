import { QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { PresentationProvider } from './features/workspace/PresentationContext.js';
import {
  FocusReadingProvider,
  ScenePositionProvider,
} from './features/workspace/SceneNavContext.js';
import { StoryProvider } from './features/workspace/StoryContext.js';
import { WorkspaceNavProvider } from './features/workspace/WorkspaceNavContext.js';
import { WorkspaceShell } from './features/workspace/WorkspaceShell.js';
import { FontProvider } from './FontContext.js';
import { appQueryClient, SseQueryBridge } from './lib/query-client.js';
import { MaintenanceBanner } from './MaintenanceBanner.js';
import { startPwa } from './pwa.js';
import { RootErrorBoundary } from './RootErrorBoundary.js';
import { SessionGate } from './SessionGate.js';
import { ShortcutKeys } from './shortcuts.js';
import { ThemeProvider } from './ThemeContext.js';
import { TransientNoticeProvider } from './ui/TransientNotice.js';
import './style.css';
import './product.css';
import './sidebar.css';
import './side-panel.css';

function App() {
  return (
    <PresentationProvider>
      <FocusReadingProvider>
        <StoryProvider>
          <ScenePositionProvider>
            <WorkspaceNavProvider>
              <WorkspaceShell />
            </WorkspaceNavProvider>
          </ScenePositionProvider>
        </StoryProvider>
      </FocusReadingProvider>
    </PresentationProvider>
  );
}

startPwa();
void createRoot(document.getElementById('root')!).render(
  <RootErrorBoundary>
    <SessionGate>
      <QueryClientProvider client={appQueryClient}>
        <SseQueryBridge />
        <MaintenanceBanner />
        <ThemeProvider>
          <FontProvider>
            <TransientNoticeProvider>
              <ShortcutKeys />
              <App />
            </TransientNoticeProvider>
          </FontProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </SessionGate>
  </RootErrorBoundary>
);
