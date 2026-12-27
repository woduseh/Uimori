import {
  defaultCreativePolicy,
  type NativeWorkPolicy,
  validateCreativePolicy,
  validateNativeWorkPolicy,
} from './creative-policy.js';
import { fail, plainObject } from './native-work-validation.js';

function changedFields<T extends object>(saved: T, initial: T): Partial<T> | undefined {
  const changed: Partial<T> = {};
  for (const key of Object.keys(saved) as (keyof T)[]) {
    if (saved[key] !== initial[key]) changed[key] = saved[key];
  }
  return Object.keys(changed).length ? changed : undefined;
}

// Old editors filled in *every* field from the selected mode. Comparing to
// the active prompt instead would pin those generated values on the next switch.
function fromModeDefaults(raw: unknown): NativeWorkPolicy {
  const saved = validateCreativePolicy(raw);
  const initial = defaultCreativePolicy(saved.mode);
  const perspective = changedFields(saved.perspective, initial.perspective);
  const context = changedFields(saved.context, initial.context);
  return {
    ...(saved.frame !== initial.frame ? { frame: saved.frame } : {}),
    ...(saved.form !== initial.form ? { form: saved.form } : {}),
    ...(perspective ? { perspective } : {}),
    ...(context ? { context } : {}),
  };
}

const groups = ['authorship', 'perspective', 'form', 'context'] as const;

/** Shared by stored data, portable archives and authoring inputs, never by generation. */
export function normalizeLegacyWorkPolicy(value: unknown): unknown {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (!Object.hasOwn(value, 'defaultPolicy') && !Object.hasOwn(value, 'policyInheritance'))
  )
    return value;
  const {
    defaultPolicy,
    policyInheritance,
    policy: current,
    ...work
  } = value as Record<string, unknown>;
  const policy =
    defaultPolicy !== undefined
      ? fromModeDefaults(defaultPolicy)
      : current === undefined
        ? {}
        : (validateNativeWorkPolicy(current) ?? {});
  if (policyInheritance !== undefined) {
    const inherited = plainObject(
      policyInheritance,
      groups,
      'NATIVE_WORK_POLICY_INHERITANCE_FIELDS'
    );
    for (const key of groups) {
      if (inherited[key] === undefined) continue;
      if (typeof inherited[key] !== 'boolean') fail('NATIVE_WORK_POLICY_INHERITANCE_VALUE');
      if (inherited[key]) delete policy[key === 'authorship' ? 'frame' : key];
    }
  }
  return Object.keys(policy).length ? { ...work, policy } : work;
}

export function legacyWorkPolicyWarning(work: unknown): string | undefined {
  if (!work || typeof work !== 'object' || Object.hasOwn(work, 'policy')) return;
  if (Object.hasOwn(work, 'defaultPolicy') || Object.hasOwn(work, 'policyInheritance')) {
    return '집필 방식과 서술권은 선택한 프롬프트를 따라요. 이전 기본값과 다른 작품 설정만 옮기니 구도와 시점을 확인해 주세요.';
  }
}
