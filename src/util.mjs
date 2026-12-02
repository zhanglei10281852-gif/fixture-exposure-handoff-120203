import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
export const bundledInputs = join(repoRoot, 'inputs');

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.writing-' + process.pid + '-' + randomUUID().slice(0, 8);
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await rename(tmp, path);
}

export function newId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 稳定的业务键：同一事实重复送达时用于幂等关联。 */
export function stableKey(...parts) {
  return parts.map((part) => (part === null || part === undefined ? '' : String(part))).join('|');
}

export function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq >= 0) {
        options[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          options[key] = true;
        } else {
          options[key] = next;
          i += 1;
        }
      }
    } else if (token.startsWith('-') && token.length > 1) {
      options[token.slice(1)] = true;
    } else {
      positional.push(token);
    }
  }
  return { positional, options };
}

export class BusinessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BusinessError';
    this.code = code;
    this.details = details;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
