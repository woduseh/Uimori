import { initializeDraftStorage } from './lib/storage-keys.js';
import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PresentationProvider } from './features/workspace/PresentationContext.js';
import { FocusReadingProvider } from './features/workspace/FocusReadingContext.js';
import { ScenePositionProvider } from './features/workspace/ScenePositionContext.js';
import { StoryBoardProvider } from './features/workspace/StoryBoardContext.js';
import { StoryProvider } from './features/workspace/StoryContext.js';
import { WorkspaceNavProvider } from './features/workspace/WorkspaceNavContext.js';
import { WorkspaceShell } from './features/workspace/WorkspaceShell.js';
import { FontProvider } from './features/settings/FontContext.js';
import { appQueryClient, SseQueryBridge } from './lib/query-client.js';
import { MaintenanceBanner } from './features/workspace/MaintenanceBanner.js';
import { startPwa } from './lib/pwa.js';
import { RootErrorBoundary } from './features/workspace/RootErrorBoundary.js';
import { SessionGate } from './features/workspace/SessionGate.js';
import { LoadingState } from './ui/LoadingState.js';
import { ShortcutKeys } from './ui/ShortcutKeys.js';
import { ThemeProvider } from './features/settings/ThemeContext.js';
import { TransientNoticeProvider } from './ui/TransientNotice.js';
import './style.css';
import './features/workspace/product.css';
import './features/workspace/sidebar.css';
import './ui/side-panel.css';

// Start draft storage hydration immediately so it runs in parallel with SessionGate's /api/session fetch.
let draftStorageSettled = false;
const draftStorageReady = initializeDraftStorage().then(() => {
  draftStorageSettled = true;
});

function App() {
  const [ready, setReady] = useState(() => draftStorageSettled);
  useEffect(() => {
    if (ready) return;
    let active = true;
    void draftStorageReady.then(() => {
      if (active) setReady(true);
    });
    return () => {
      active = false;
    };
  }, [ready]);
  if (!ready) return <LoadingState />;
  return (
    <PresentationProvider>
      <FocusReadingProvider>
        <StoryProvider>
          <ScenePositionProvider>
            <WorkspaceNavProvider>
              <StoryBoardProvider>
                <WorkspaceShell />
              </StoryBoardProvider>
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
