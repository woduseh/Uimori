import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CHAT_BACKUP_FORMAT, CHAT_BACKUP_VERSION } from '../../core/chat-backup.js';
import {
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
} from '../../core/content-model.js';
import {
  NATIVE_ARCHIVE_FORMAT,
  NATIVE_ARCHIVE_VERSION,
  NATIVE_TRANSFER_FORMAT,
  NATIVE_TRANSFER_MAX_VERSION,
  NATIVE_TRANSFER_MIN_VERSION,
} from '../../core/native-transfer.js';
import {
  NATIVE_WORK_SCRIPT_HOOK_NAMES,
  NATIVE_WORK_SCRIPT_LANGUAGES,
  WORK_SCRIPT_HOST_API_VERSION,
} from '../../core/work-script-types.js';
import { appGuideText } from '../app-guides.js';
import { APP_VERSION } from '../app-version.js';
import { DATABASE_SCHEMA_VERSION } from '../db/database-schema.js';

export const MCP_CAPABILITIES_URI = 'uimori://capabilities';

const DIRECTORY = fileURLToPath(new URL('../../docs/skills/', import.meta.url));
const GUIDE_LINK = /\]\(\.\.\/\.\.\/([A-Z0-9-]+)\.md(#[^)\s]*)?\)/gu;
// https://modelcontextprotocol.io/extensions/skills/overview (2026-11-28): the final segment of the
// skill path must equal the frontmatter name, which follows the Agent Skills naming rules.
const SKILL_NAME = /^[\da-z]+(?:-[\da-z]+)*$/u;

type SkillFile = { uri: string; text: string; size: number; digest: string };
type Skill = {
  uri: string;
  frontmatter: { name: string; description: string };
  files: SkillFile[];
};

function skillFile(uri: string, text: string): SkillFile {
  const bytes = Buffer.from(text, 'utf8');
  return {
    uri,
    text,
    size: bytes.length,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

function frontmatter(name: string, text: string): Skill['frontmatter'] {
  const block = /^---\n([\s\S]*?)\n---\n/u.exec(text)?.[1];
  if (block === undefined) throw new Error(`Skill ${name}: SKILL.md needs frontmatter`);
  const values = new Map<string, string>();
  for (const line of block.split('\n')) {
    const field = /^(name|description): (\S.*\S|\S)$/u.exec(line);
    if (!field || /: | #|^['"[\]{}>|&*!%@`,?-]/u.test(field[2]!))
      throw new Error(`Skill ${name}: frontmatter line is not a plain name or description`);
    values.set(field[1]!, field[2]!);
  }
  const description = values.get('description');
  if (values.get('name') !== name || !SKILL_NAME.test(name) || !description)
    throw new Error(`Skill ${name}: frontmatter name must equal the folder name`);
  return { name, description };
}

let loaded: Skill[] | undefined;
function skills(): Skill[] {
  loaded ??= readdirSync(DIRECTORY, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      const source = readFileSync(`${DIRECTORY}${name}/SKILL.md`, 'utf8').replaceAll('\r\n', '\n');
      const guides = [...new Set([...source.matchAll(GUIDE_LINK)].map((match) => match[1]!))];
      const text = source.replace(
        GUIDE_LINK,
        (_link, guide: string, fragment?: string) => `](guides/${guide}.md${fragment ?? ''})`
      );
      const root = `skill://${name}`;
      return {
        uri: `${root}/SKILL.md`,
        frontmatter: frontmatter(name, text),
        files: [
          skillFile(`${root}/SKILL.md`, text),
          ...guides.map((guide) => {
            const body = appGuideText(guide);
            if (body === undefined) throw new Error(`Skill ${name}: no guide ${guide}`);
            return skillFile(`${root}/guides/${guide}.md`, body);
          }),
        ],
      };
    });
  return loaded;
}

const entry = (skill: Skill) => ({
  uri: skill.uri,
  frontmatter: skill.frontmatter,
  resources: skill.files.map(({ uri, digest, size }) => ({ uri, digest, size })),
});

export const listMcpSkills = () => skills().map(entry);

export function getMcpSkill(uri: string) {
  const skill = skills().find((candidate) => candidate.uri === uri);
  return skill ? entry(skill) : undefined;
}

let cachedCapabilities: { text: string; size: number } | undefined;
function capabilitiesResource(): { text: string; size: number } {
  if (!cachedCapabilities) {
    const text = `${JSON.stringify(
      {
        appVersion: APP_VERSION,
        database: {
          schemaVersion: DATABASE_SCHEMA_VERSION,
        },
        formats: {
          nativeWork: NATIVE_WORK_FORMAT,
          nativePersona: NATIVE_PERSONA_FORMAT,
          nativeModule: NATIVE_MODULE_FORMAT,
          nativeTransfer: {
            format: NATIVE_TRANSFER_FORMAT,
            minVersion: NATIVE_TRANSFER_MIN_VERSION,
            maxVersion: NATIVE_TRANSFER_MAX_VERSION,
          },
          nativeArchive: {
            format: NATIVE_ARCHIVE_FORMAT,
            version: NATIVE_ARCHIVE_VERSION,
          },
          chatBackup: {
            format: CHAT_BACKUP_FORMAT,
            version: CHAT_BACKUP_VERSION,
          },
        },
        workScript: {
          hostApi: WORK_SCRIPT_HOST_API_VERSION,
          hooks: [...NATIVE_WORK_SCRIPT_HOOK_NAMES],
          languages: [...NATIVE_WORK_SCRIPT_LANGUAGES],
        },
      },
      null,
      2
    )}\n`;
    cachedCapabilities = { text, size: Buffer.byteLength(text, 'utf8') };
  }
  return cachedCapabilities;
}

export const listMcpResources = () => [
  {
    uri: MCP_CAPABILITIES_URI,
    name: 'capabilities',
    mimeType: 'application/json',
    size: capabilitiesResource().size,
  },
  ...skills().flatMap((skill) =>
    skill.files.map(({ uri, size }) => ({
      uri,
      name: uri.slice('skill://'.length),
      mimeType: 'text/markdown',
      size,
    }))
  ),
];

export function readMcpResource(uri: string) {
  if (uri === MCP_CAPABILITIES_URI) {
    return {
      uri: MCP_CAPABILITIES_URI,
      mimeType: 'application/json',
      text: capabilitiesResource().text,
    };
  }
  const file = skills()
    .flatMap((skill) => skill.files)
    .find((candidate) => candidate.uri === uri);
  return file ? { uri: file.uri, mimeType: 'text/markdown', text: file.text } : undefined;
}
