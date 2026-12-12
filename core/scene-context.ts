import type { RunSnapshot } from './types.js';

export type SceneContext = {
  revision: number;
  requestText: string | null;
  requestEnabled: boolean;
  sceneEnabled: boolean;
};

export function sceneInContext(scene: RunSnapshot['history'][number]) {
  return scene.sceneContext?.sceneEnabled !== false;
}

// Scene numbers follow the saved ancestry, even when the model can only see part of it.
export function numberedContextScenes(history: RunSnapshot['history']) {
  return history.flatMap((source, index) =>
    sceneInContext(source) ? [{ source, sceneNumber: index + 1 }] : []
  );
}
