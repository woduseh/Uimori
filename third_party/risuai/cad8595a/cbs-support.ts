// SPDX-License-Identifier: GPL-3.0-only
// Snapshot of RisuAI (https://github.com/kwaroran/RisuAI) at commit cad8595aa39620df4246f56918f0962c2aa0263a.
// Upstream sources: src/ts/util.ts:503-514,989-1008,1101-1115 and src/ts/polyfill.ts:12-21.
// Copyright (c) Kwaroran and the RisuAI contributors. Licensed under GPL-3.0-only; see ./LICENSE.
// Uimori only needs default variable parsing and the lorebook helpers. parseKeyValue
// accepts undefined. safeStructuredClone uses a JSON fallback in place of rfdc.

export function parseKeyValue(template: string | undefined | null): [string, string][] {
  try {
    if (!template) {
      return [];
    }

    const keyValue: [string, string][] = [];

    for (const line of template.split('\n')) {
      const [key, value] = line.split('=');
      if (key && value) {
        keyValue.push([key, value]);
      }
    }

    return keyValue;
  } catch (_error) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// src/ts/util.ts:503-514,1101-1115
// ---------------------------------------------------------------------------

export function sfc32(a: number, b: number, c: number, d: number) {
  return () => {
    a |= 0;
    b |= 0;
    c |= 0;
    d |= 0;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

export function pickHashRand(cid: number, word: string): number {
  let hashAddress = 5515;
  const rand = (w: string) => {
    for (let counter = 0; counter < w.length; counter++) {
      hashAddress = ((hashAddress << 5) + hashAddress) + w.charCodeAt(counter);
    }
    return hashAddress;
  };
  const randF = sfc32(rand(word), rand(word), rand(word), rand(word));
  const v = cid % 1000;
  for (let i = 0; i < v; i++) {
    randF();
  }
  return randF();
}

// ---------------------------------------------------------------------------
// src/ts/polyfill.ts:12-21
// ---------------------------------------------------------------------------

export function safeStructuredClone<T>(data: T): T {
  try {
    return structuredClone(data);
  } catch (_error) {
    return JSON.parse(JSON.stringify(data)) as T;
  }
}
