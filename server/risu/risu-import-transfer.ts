import { createHash } from 'node:crypto';
import type { RisuContent } from '../../core/risu-content.js';
import { NATIVE_PERSONA_FORMAT, validateNativePersona } from '../../core/native-persona.js';
import { inspectTransferRequirements } from '../../core/native-transfer-requirements.js';
import {
  NATIVE_TRANSFER_FORMAT,
  type NativeTransferContent,
  type NativeTransferFile,
} from '../../core/native-transfer.js';
import type { RisuImportPreview } from '../../core/risu-import.js';
import { tryConvertRisuPersonaToNative } from './risu-persona-conversion.js';
import { inspectBundle } from '../library/resource-bundle.js';
import {
  validatePreparedNativeTransfer,
  type PreparedNativeTransferFile,
} from '../../core/native-transfer-validation.js';
import { asString, type RisuCard, type RisuCardInput } from './risu-import-types.js';
import type { RisuImportFindings } from './risu-import-findings.js';

type TransferInput = {
  input: RisuCardInput;
  card: RisuCard;
  pkg: RisuContent;
  title: string;
  lore: RisuImportPreview['lore'];
  findings: RisuImportFindings;
};
export function buildRisuTransfer(
  value: TransferInput & { images: PreparedNativeTransferFile['images']; prepared: true }
): { file: PreparedNativeTransferFile; preview: RisuImportPreview };
export function buildRisuTransfer(
  value: TransferInput & { images: NativeTransferFile['images']; prepared?: false }
): { file: NativeTransferFile; preview: RisuImportPreview };
export function buildRisuTransfer({
  input,
  card,
  pkg,
  title,
  images,
  lore,
  findings,
  prepared = false,
}: TransferInput & {
  images: PreparedNativeTransferFile['images'];
  prepared?: boolean;
}): { file: PreparedNativeTransferFile; preview: RisuImportPreview } {
  const { kind } = input;
  const personaPng = 'personaPng' in input ? input.personaPng : undefined;
  // Persona exports carry plain user data. Never interpret their profile as a
  // character-card program or use the private list note as a prompt description.
  const convertedPersona = personaPng
    ? ({
        format: NATIVE_PERSONA_FORMAT,
        kind: 'persona' as const,
        title,
        description: '',
        persona: validateNativePersona({
          version: 1,
          profileMd: personaPng.personaPrompt,
          note: personaPng.note,
          images: pkg.images ?? [],
          portraitImageId: pkg.portraitImageId,
        }),
      } as const)
    : kind === 'persona'
      ? tryConvertRisuPersonaToNative({
          title,
          description: pkg.description,
          pkg,
        })
      : null;
  const source: NativeTransferContent['source'] = convertedPersona
    ? {
        id: pkg.id,
        revision: 1,
        ...convertedPersona,
      }
    : {
        id: pkg.id,
        revision: 1,
        kind,
        title,
        description: pkg.description,
        text: pkg.body!,
        loading: 'pinned',
        relatedIds: [],
        package: pkg,
      };
  const contents = [{ key: kind, source, modules: [] }];
  const file: PreparedNativeTransferFile = {
    format: NATIVE_TRANSFER_FORMAT,
    version: inspectTransferRequirements({ contents, prompts: [] }).minimumVersion,
    roots: [{ kind: 'content', key: kind }],
    contents,
    prompts: [],
    images,
  };
  const transfer = prepared
    ? {
        digest: createHash('sha256')
          .update(JSON.stringify(validatePreparedNativeTransfer(file).file))
          .digest('hex'),
      }
    : inspectBundle(file);
  const digest = createHash('sha256')
    .update(
      JSON.stringify({ version: 9, transfer: transfer.digest, kind, findings: findings.list, lore })
    )
    .digest('hex');
  const preview: RisuImportPreview = {
    kind,
    ...(personaPng ? { personaPng: true } : {}),
    ...(convertedPersona ? { nativePersona: true } : {}),
    digest,
    title,
    description: asString(card.creator_notes),
    format: input.format,
    summary: { lore: pkg.lore.length, starts: pkg.starts!.length, images: pkg.images!.length },
    lore,
    findings: findings.list,
  };
  return { file, preview };
}
