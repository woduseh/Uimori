import { describe, expect, test } from 'vitest';
import { initialModelWorkspaceScreen } from '../web/features/providers/ProviderManagement.js';
import { unconfiguredModelAction } from '../web/features/workspace/StoryComposerDock.js';

describe('model setup routing', () => {
  test('initialModelWorkspaceScreen opens provider setup when zero connections exist', () => {
    expect(initialModelWorkspaceScreen({ connectionsCount: 0, modelsCount: 0 })).toBe('providers');
    expect(
      initialModelWorkspaceScreen({
        detailRequest: { kind: 'models' },
        connectionsCount: 0,
        modelsCount: 0,
      })
    ).toBe('providers');
    expect(
      initialModelWorkspaceScreen({
        detailRequest: { kind: 'new-model' },
        connectionsCount: 0,
        modelsCount: 0,
      })
    ).toBe('providers');
  });

  test('initialModelWorkspaceScreen picks models when connections exist without presets, and roles when presets exist', () => {
    expect(initialModelWorkspaceScreen({ connectionsCount: 1, modelsCount: 0 })).toBe('models');
    expect(initialModelWorkspaceScreen({ connectionsCount: 1, modelsCount: 2 })).toBe('roles');
    expect(
      initialModelWorkspaceScreen({
        detailRequest: { kind: 'providers' },
        connectionsCount: 2,
        modelsCount: 3,
      })
    ).toBe('providers');
    expect(
      initialModelWorkspaceScreen({
        detailRequest: { kind: 'new-model' },
        connectionsCount: 1,
        modelsCount: 0,
      })
    ).toBe('model');
    expect(
      initialModelWorkspaceScreen({
        detailRequest: { kind: 'connections' },
        connectionsCount: 1,
        modelsCount: 2,
      })
    ).toBe('connections');
  });

  test('unconfiguredModelAction routes composer notice to providers, newModel, or modelRoles', () => {
    expect(unconfiguredModelAction(undefined)).toEqual({
      label: '프로바이더 등록',
      target: 'providers',
    });
    expect(unconfiguredModelAction({ connections: [], models: [] })).toEqual({
      label: '프로바이더 등록',
      target: 'providers',
    });
    expect(
      unconfiguredModelAction({
        connections: [{ id: 'c1', enabled: true }],
        models: [],
      })
    ).toEqual({
      label: '모델 프리셋 등록',
      target: 'newModel',
    });
    expect(
      unconfiguredModelAction({
        connections: [{ id: 'c1', enabled: true }],
        models: [{ id: 'm1', connectionId: 'c1', enabled: false }],
      })
    ).toEqual({
      label: '모델 프리셋 등록',
      target: 'newModel',
    });
    expect(
      unconfiguredModelAction({
        connections: [{ id: 'c1', enabled: false }],
        models: [{ id: 'm1', connectionId: 'c1', enabled: true }],
      })
    ).toEqual({
      label: '모델 프리셋 등록',
      target: 'newModel',
    });
    expect(
      unconfiguredModelAction({
        connections: [{ id: 'c1', enabled: true }],
        models: [{ id: 'm1', connectionId: 'c1', enabled: true }],
      })
    ).toEqual({
      label: '역할별 모델',
      target: 'modelRoles',
    });
  });
});
