import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { once } from 'node:events';
import { GenerationPipelineService } from './generationPipeline.service.js';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

import { spawn } from 'child_process';
const mockSpawn = vi.mocked(spawn);

function makeSpawnSuccess() {
  const child = {
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      if (ev === 'close') setTimeout(() => fn(0), 0);
    },
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
  };
  mockSpawn.mockReturnValueOnce(child as never);
  return child;
}

function makeSpawnFail(stderr = 'openscad error') {
  const child = {
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      if (ev === 'close') setTimeout(() => fn(1), 0);
    },
    stdout: { on: vi.fn() },
    stderr: {
      on: (ev: string, fn: (buf: Buffer) => void) => {
        if (ev === 'data') fn(Buffer.from(stderr));
      },
    },
  };
  mockSpawn.mockReturnValueOnce(child as never);
  return child;
}

let tmpDir: string;
let svc: GenerationPipelineService;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-test-'));
  await fs.mkdir(path.join(tmpDir, 'library'), { recursive: true });
  await fs.mkdir(path.join(tmpDir, 'custom'), { recursive: true });
  svc = new GenerationPipelineService(tmpDir, '/fake/generator', '/fake/libbuilder');
  vi.clearAllMocks();
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('getStatus', () => {
  it('returns not-found when no dir exists', async () => {
    expect(await svc.getStatus('abc123')).toBe('not-found');
  });

  it('returns complete when library/hash/ortho.png exists', async () => {
    const dir = path.join(tmpDir, 'library', 'abc123');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'ortho.png'), 'x');
    expect(await svc.getStatus('abc123')).toBe('complete');
  });

  it('returns failed when error.txt exists', async () => {
    const dir = path.join(tmpDir, 'custom', 'abc123');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'error.txt'), 'boom');
    expect(await svc.getStatus('abc123')).toBe('failed');
  });

  it('returns pending when dir exists but ortho.png absent', async () => {
    const dir = path.join(tmpDir, 'custom', 'abc123');
    await fs.mkdir(dir, { recursive: true });
    expect(await svc.getStatus('abc123')).toBe('pending');
  });
});

describe('enqueue', () => {
  it('returns pending and emits generation:complete on success', async () => {
    // spawn is called 6 times (1 STL + 5 images); all succeed
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();

    const events: string[] = [];
    svc.on('generation:complete', ({ hash }: { hash: string }) => events.push(hash));

    const completed = once(svc, 'generation:complete');
    const status = await svc.enqueue('hash1', { width: [2, 0] }, '/fake/base.scad');
    expect(status).toBe('pending');

    // Wait for async job to complete
    await completed;
    expect(events).toContain('hash1');
  });

  it('emits generation:failed and writes error.txt on spawn failure', async () => {
    makeSpawnFail('openscad crashed');
    // Only first spawn fails; remaining calls don't matter
    mockSpawn.mockReturnValue({ on: vi.fn(), stdout: { on: vi.fn() }, stderr: { on: vi.fn() } } as never);

    const errors: string[] = [];
    svc.on('generation:failed', ({ hash }: { hash: string }) => errors.push(hash));

    const failed = once(svc, 'generation:failed');
    await svc.enqueue('hash2', { width: [2, 0] }, '/fake/base.scad');
    await failed;

    expect(errors).toContain('hash2');
    const errContent = await fs.readFile(path.join(tmpDir, 'custom', 'hash2', 'error.txt'), 'utf-8');
    expect(errContent).toContain('openscad crashed');
  });

  it('does not raise an unhandled rejection when mkdir fails, and still emits generation:failed', async () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    const errors: string[] = [];
    svc.on('generation:failed', ({ hash }: { hash: string }) => errors.push(hash));

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandledRejection);

    const failed = once(svc, 'generation:failed');
    await svc.enqueue('hash-mkdir-fail', { width: [2, 0] }, '/fake/base.scad');
    await failed;

    process.off('unhandledRejection', onUnhandledRejection);
    mkdirSpy.mockRestore();

    expect(unhandled).toHaveLength(0);
    expect(errors).toContain('hash-mkdir-fail');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent enqueue calls for same hash', async () => {
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();

    const completed = once(svc, 'generation:complete');
    const p1 = svc.enqueue('hash3', { width: [2, 0] }, '/fake/base.scad');
    const p2 = svc.enqueue('hash3', { width: [2, 0] }, '/fake/base.scad');
    await Promise.all([p1, p2]);
    await completed;

    // spawn should only have been called once (6 calls for 1 job, not 12 for 2)
    expect(mockSpawn).toHaveBeenCalledTimes(6);
  });

  it('returns complete immediately if already done', async () => {
    const dir = path.join(tmpDir, 'library', 'done-hash');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'ortho.png'), 'x');

    const status = await svc.enqueue('done-hash', { width: [2, 0] }, '/fake/base.scad');
    expect(status).toBe('complete');
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe('seed', () => {
  it('generates into library/ subdir', async () => {
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();
    makeSpawnSuccess();

    const events: string[] = [];
    svc.on('generation:complete', ({ hash }: { hash: string }) => events.push(hash));

    const completed = once(svc, 'generation:complete');
    await svc.seed('lib-hash', { width: [2, 0] }, '/fake/base.scad');
    await completed;

    expect(events).toContain('lib-hash');
    // Dir should be under library/, not custom/
    await expect(fs.access(path.join(tmpDir, 'library', 'lib-hash'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(tmpDir, 'custom', 'lib-hash'))).rejects.toThrow();
  });
});

describe('concurrency', () => {
  // A spawned child that stays running until release() closes it.
  function makeHeldSpawns() {
    const pending: Array<{ args: string[]; close: () => void }> = [];
    mockSpawn.mockImplementation(((_cmd: string, args: string[]) => ({
      on: (ev: string, fn: (code: number) => void) => { if (ev === 'close') pending.push({ args, close: () => fn(0) }); },
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
    })) as never);
    return {
      running: () => pending.length,
      // Close the running step of the job whose files live under .../<hash>/.
      release: (hash: string) => {
        const i = pending.findIndex((p) => p.args.some((a) => a.includes(`${path.sep}${hash}${path.sep}`)));
        if (i < 0) throw new Error(`no running step for ${hash}`);
        pending.splice(i, 1)[0].close();
      },
    };
  }

  const scriptOf = (call: unknown[]) => (call[1] as string[])[1];   // params.json path holds the hash

  // Jobs touch the real filesystem before each spawn; wait until the held-spawn count stops moving.
  async function settle() {
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 2));
  }

  it('runs at most maxWorkers jobs at once and starts the next when one finishes', async () => {
    const held = makeHeldSpawns();
    const capped = new GenerationPipelineService(tmpDir, '/fake/generator', '/fake/libbuilder', 2);
    for (const h of ['a', 'b', 'c', 'd']) await capped.seed(h, { width: [2, 0] }, '/fake/base.scad');
    await settle();
    expect(held.running()).toBe(2);
    expect(capped.backlog()).toEqual({ running: 2, queued: 2 });
    expect(await capped.getStatus('d')).toBe('pending');          // queued jobs still report pending

    held.release('a');                                            // job a: STL step done -> its ortho render spawns
    await settle();
    expect(held.running()).toBe(2);                               // still a + b, no third job yet
    expect(capped.backlog().queued).toBe(2);
    for (let i = 0; i < 5; i++) { held.release('a'); await settle(); } // a's five renders
    expect(capped.backlog()).toEqual({ running: 2, queued: 1 });  // c started in a's slot
    expect(held.running()).toBe(2);
    held.release('c');                                            // c really is the one running now
  });

  it('runs a user customization before library seeds that are still queued', async () => {
    makeHeldSpawns();
    const capped = new GenerationPipelineService(tmpDir, '/fake/generator', '/fake/libbuilder', 1);
    for (const h of ['lib1', 'lib2', 'lib3']) await capped.seed(h, { width: [2, 0] }, '/fake/base.scad');
    await capped.enqueue('user1', { width: [2, 0] }, '/fake/base.scad');
    await settle();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(scriptOf(mockSpawn.mock.calls[0])).toContain(path.join('library', 'lib1'));
    expect(capped.backlog()).toEqual({ running: 1, queued: 3 });
    expect(capped.nextQueued()).toBe('user1');
  });

  it('defaults to half the CPUs, at least one', () => {
    expect(GenerationPipelineService.defaultWorkers(4)).toBe(2);
    expect(GenerationPipelineService.defaultWorkers(1)).toBe(1);
    expect(GenerationPipelineService.defaultWorkers(9)).toBe(4);
  });
});
