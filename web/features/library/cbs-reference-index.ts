import { parseOwnJson } from '../../lib/json.js';
import { useEffect, useMemo, useState } from 'react';
import {
  createCbsReferenceIndexer,
  nativeRisuContentReferenceInput,
  nativeRisuPresetReferenceInput,
  type CbsReferenceIndex,
  type CbsReferenceInput,
} from '../../../core/cbs-references.js';
import type { RisuContentSource } from '../../../core/risu-native.js';
import type { CbsNames } from '../../ui/CodeField.js';

const REFERENCE_INDEX_DELAY_MS = 300;
const EMPTY_CBS_REFERENCE_INDEX: CbsReferenceIndex = {
  variables: [],
  findings: [],
  dynamic: {
    chat: { reads: 0, writes: 0 },
    temp: { reads: 0, writes: 0 },
    global: { reads: 0, writes: 0 },
  },
};

function useIndex<T>(source: T, input: (source: T) => CbsReferenceInput, enabled = true) {
  const [indexer] = useState(createCbsReferenceIndexer);
  const [settled, setSettled] = useState(source);
  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => setSettled(source), REFERENCE_INDEX_DELAY_MS);
    return () => clearTimeout(timer);
  }, [source, enabled]);
  return useMemo(
    () => (enabled ? indexer(input(settled)) : EMPTY_CBS_REFERENCE_INDEX),
    [indexer, input, settled, enabled]
  );
}

export const useContentReferences = (native: RisuContentSource, enabled = true) =>
  useIndex(native, nativeRisuContentReferenceInput, enabled);

export const usePresetReferences = (preset: Record<string, unknown>, enabled = true) =>
  useIndex(preset, nativeRisuPresetReferenceInput, enabled);

export function useCbsNames(index: CbsReferenceIndex): CbsNames {
  const names: CbsNames = { chat: [], temp: [], global: [], toggles: [] };
  for (const entry of index.variables) {
    names[entry.scope].push(entry.name);
    if (entry.toggle !== null) names.toggles.push(entry.toggle);
  }
  const key = JSON.stringify(names);
  return useMemo(() => parseOwnJson(key) as CbsNames, [key]);
}
