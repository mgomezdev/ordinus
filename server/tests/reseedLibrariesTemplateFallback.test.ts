import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createClient } from '@libsql/client';
import type { Client } from '@libsql/client';
import { sep } from 'node:path';
import pino from 'pino';

const GENERATOR_SCAD = `${sep}generator${sep}gridfinity_basic_cup.scad`;
const reads = vi.hoisted(() => [] as string[]);
const writes = vi.hoisted(() => [] as [string, string][]);

// The library ships no .scad of its own; only the generator template exists.
vi.mock('node:fs', () => ({
  readFileSync: vi.fn((filePath: string) => {
    const p = String(filePath);
    reads.push(p);
    if (p.includes('manifest.json')) {
      return JSON.stringify({
        version: '1.0.0',
        libraries: [{ id: 'tpl-lib', name: 'Template Lib', path: '/libraries/tpl-lib/index.json' }],
      });
    }
    if (p.endsWith('index.json')) {
      return JSON.stringify({
        version: '1.0.0',
        baseModel: 'gridfinity_basic_cup.scad',
        items: [{ id: 'item-1', name: 'Item 1', widthUnits: 1, heightUnits: 1, color: '#000', categories: ['bin'] }],
      });
    }
    if (p.endsWith(GENERATOR_SCAD)) return Buffer.from('// template');
    throw new Error(`Unexpected readFileSync: ${p}`);
  }),
  existsSync: vi.fn((filePath: string) => !String(filePath).endsWith(`tpl-lib${sep}gridfinity_basic_cup.scad`)),
  mkdirSync: vi.fn(),
  copyFileSync: vi.fn(),
  writeFileSync: vi.fn((p: string, data: Buffer) => { writes.push([String(p), Buffer.from(data).toString()]); }),
}));

vi.mock('../src/logger.js', async () => {
  const pino = (await import('pino')).default;
  return { logger: pino({ level: 'silent' }) };
});

const { runMigrations } = await import('../src/db/migrate.js');
const { reseedLibraryData } = await import('../src/db/reseedLibraries.js');

describe('reseedLibraryData — base model falls back to the generator template', () => {
  let client: Client;

  beforeAll(async () => {
    client = createClient({ url: ':memory:' });
    await runMigrations(client);
    await reseedLibraryData(client, pino({ level: 'silent' }));
  });

  afterAll(() => client.close());

  it('copies the generator template when the library has no base model file', async () => {
    const rows = await client.execute(`SELECT base_model_path FROM libraries WHERE id = 'tpl-lib'`);
    expect(rows.rows[0]?.base_model_path).toMatch(/tpl-lib[\\/]gridfinity_basic_cup\.scad$/);
    expect(reads.some(p => p.endsWith(GENERATOR_SCAD))).toBe(true);
    expect(writes.find(([p]) => p.endsWith(`tpl-lib${sep}gridfinity_basic_cup.scad`))?.[1]).toBe('// template');
  });
});
