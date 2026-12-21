import { useId } from 'react';

export type TabLinkageMode = 'single' | 'per-tab';

export type TabLinkageOptions<T extends string> = {
  prefix: string;
  active: T;
  mode?: TabLinkageMode;
  panelId?: string;
  panelIds?: Partial<Record<T, string>>;
  tabId?: (value: T) => string;
  isMounted?: (value: T) => boolean;
};

export type LinkedTabProps = {
  id: string;
  controls?: string;
};

export type LinkedTabPanelProps = {
  id: string;
  role: 'tabpanel';
  'aria-labelledby': string;
};

export type TabLinkage<T extends string> = {
  tabId: (value: T) => string;
  panelId: (value?: T) => string;
  tabProps: (value: T) => LinkedTabProps;
  panelProps: (value?: T) => LinkedTabPanelProps;
};

export function createTabLinkage<T extends string>({
  prefix,
  active,
  mode = 'per-tab',
  panelId: sharedPanelId,
  panelIds,
  tabId: customTabId,
  isMounted,
}: TabLinkageOptions<T>): TabLinkage<T> {
  const resolveTabId = (value: T) => (customTabId ? customTabId(value) : `${prefix}-tab-${value}`);

  const resolvePanelId = (value?: T) => {
    const key = value ?? active;
    if (mode === 'single') return sharedPanelId ?? `${prefix}-panel`;
    return panelIds?.[key] ?? `${prefix}-panel-${key}`;
  };

  const resolveMounted = (value: T) => {
    if (isMounted) return isMounted(value);
    return mode === 'single' ? true : value === active;
  };

  return {
    tabId: resolveTabId,
    panelId: resolvePanelId,
    tabProps(value: T): LinkedTabProps {
      return {
        id: resolveTabId(value),
        controls: resolveMounted(value) ? resolvePanelId(value) : undefined,
      };
    },
    panelProps(value?: T): LinkedTabPanelProps {
      const target = value ?? active;
      return {
        id: resolvePanelId(target),
        role: 'tabpanel',
        'aria-labelledby': resolveTabId(target),
      };
    },
  };
}

export function useTabLinkage<T extends string>(
  options: Omit<TabLinkageOptions<T>, 'prefix'> & { prefix?: string }
): TabLinkage<T> {
  const generatedId = useId();
  return createTabLinkage({
    ...options,
    prefix: options.prefix ?? generatedId,
  });
}
