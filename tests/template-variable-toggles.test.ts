import { describe, expect, test } from 'vitest';
import phemeNovel from '../server/library/builtin-prompts/pheme-novel.json' with { type: 'json' };
import {
  groupTemplateVariablesByDeclaration,
  parseTemplateVariableToggleCatalog,
  templateVariableGroupId,
  templateVariableGroupTitle,
  templateVariableToggleDeclarations,
  type TemplateVariableProfile,
} from '../core/template-variables.js';
import {
  nativeRisuPresetVariableDefaults,
  type NativeRisuPreset,
} from '../core/risu-native-preset.js';

describe('template variable toggle grouping', () => {
  const preset = phemeNovel.nativeRisuPreset as NativeRisuPreset;
  const declaration = String(preset.preset.customPromptTemplateToggle);
  const defaultKeys = Object.keys(nativeRisuPresetVariableDefaults(preset));

  test('groups pheme-novel default variables into subgroups, merges captions, and prunes empty dividers/groups', () => {
    const layout = groupTemplateVariablesByDeclaration(defaultKeys, declaration);

    expect(layout.hasControls).toBe(true);
    expect(layout.unmatchedKeys).toEqual([]);
    expect(layout.subgroups.map((subgroup) => subgroup.name)).toEqual([
      'Phēmē · 기본 설정',
      'Phēmē · 시점·문체',
      'Phēmē · 전개·취향',
    ]);

    const basic = layout.subgroups[0]!;
    expect(
      basic.items.some((item) => item.type === 'divider' && item.label === '창작 기본 규칙')
    ).toBe(true);
    const authorship = basic.items.find(
      (item) => item.type === 'control' && item.key === 'pheme_authorship_scope'
    );
    expect(authorship?.type === 'control' ? authorship.control.label : null).toBe(
      '유저 캐릭터 서술권'
    );
    expect(authorship?.type === 'control' ? authorship.control.description : null).toContain(
      '유저 캐릭터의 대사·행동·내면을 AI가 함께 쓸지 정합니다.'
    );

    const viewpointGroup = layout.subgroups[1]!;
    expect(viewpointGroup.keys).toEqual(['pheme_viewpoint', 'pheme_emphasis_dialogue']);
    expect(viewpointGroup.items.some((item) => item.type === 'divider')).toBe(false);
    const viewpoint = viewpointGroup.items.find(
      (item) => item.type === 'control' && item.key === 'pheme_viewpoint'
    );
    expect(viewpoint?.type === 'control' ? viewpoint.control.options?.[0]?.label : null).toBe(
      '자동'
    );
    expect(viewpoint?.type === 'control' ? viewpoint.control.description : null).toContain(
      '3인칭 제한은 서술자의 거리를 유지하고'
    );

    const pacingGroup = layout.subgroups[2]!;
    expect(pacingGroup.items.filter((item) => item.type === 'divider').map((d) => d.label)).toEqual(
      ['장면 전개', '취향·매력']
    );
  });

  test('separates unmatched keys while keeping matched controls grouped', () => {
    const layout = groupTemplateVariablesByDeclaration(
      ['pheme_viewpoint', 'custom_counter', 'hp'],
      declaration
    );

    expect(layout.hasControls).toBe(true);
    expect(layout.subgroups).toHaveLength(1);
    expect(layout.subgroups[0]?.keys).toEqual(['pheme_viewpoint']);
    expect(layout.unmatchedKeys).toEqual(['custom_counter', 'hp']);
  });

  test('falls back cleanly when no keys match or toggle declaration is invalid', () => {
    const noMatch = groupTemplateVariablesByDeclaration(['hp', 'gold'], declaration);
    expect(noMatch).toEqual({
      hasControls: false,
      subgroups: [],
      unmatchedKeys: ['hp', 'gold'],
    });

    const malformed = 'dup=첫번째\ndup=중복키';
    expect(parseTemplateVariableToggleCatalog(malformed).byKey.size).toBe(0);
    expect(groupTemplateVariablesByDeclaration(['dup'], malformed)).toEqual({
      hasControls: false,
      subgroups: [],
      unmatchedKeys: ['dup'],
    });
  });

  test('extracts preset and package toggle declarations and resolves titles', () => {
    const profile: TemplateVariableProfile = {
      promptPresets: {
        main: {
          title: 'Phēmē · 소설 V5.6.0',
          program: { nativeRisuPreset: preset },
        },
      },
      packageAttachments: [{ id: 'mod-1', revision: 1, role: 'module' }],
      packages: [
        {
          version: 2,
          id: 'mod-1',
          revision: 1,
          title: '상태창 모듈',
          description: '',
          lore: [],
          nativeRisu: {
            version: 1,
            sourceHash: 'a'.repeat(64),
            assets: [],
            card: {},
            module: {
              customModuleToggle: 'lang=언어=select=한국어,영어',
            },
          },
        },
      ],
    };

    const declarations = templateVariableToggleDeclarations(profile);
    const presetId = templateVariableGroupId({ kind: 'preset', title: 'Phēmē · 소설 V5.6.0' });
    const moduleId = templateVariableGroupId({
      kind: 'package',
      role: 'module',
      title: '상태창 모듈',
    });

    expect(declarations[presetId]).toBe(declaration);
    expect(declarations[moduleId]).toBe('lang=언어=select=한국어,영어');
    expect(templateVariableGroupTitle(presetId)).toBe('프롬프트 프리셋: Phēmē · 소설 V5.6.0');
    expect(templateVariableGroupTitle(moduleId)).toBe('사용 자료: 상태창 모듈');
    expect(templateVariableGroupTitle('chat')).toBe('이 채팅에만 있는 변수');
  });
});
