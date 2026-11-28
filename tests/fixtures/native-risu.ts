import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { RisuContentSource } from '../../core/risu-native.js';
import { readCharacterCard } from '../../server/risu/character-card-file.js';
import { importRisuVariableDefaults } from '../../server/risu/risu-variable-defaults.js';

export function readNativeRisuSample(path: string): {
  native: RisuContentSource;
  variables: Record<string, string>;
} {
  const card = readCharacterCard({ name: basename(path), uploadId: 'local-read-only' }, 'bot', () =>
    readFileSync(path)
  );
  const native: RisuContentSource = {
    version: 1,
    card: card.nativeCard,
    module: card.nativeModule,
    assets: [],
    sourceHash: card.hash,
  };
  const extensions = native.card.extensions as
    | { risuai?: { defaultVariables?: unknown } }
    | undefined;
  return {
    native,
    variables: importRisuVariableDefaults(extensions?.risuai?.defaultVariables) ?? {},
  };
}
