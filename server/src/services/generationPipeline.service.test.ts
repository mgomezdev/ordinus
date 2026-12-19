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
  mockSpawn.mockReset();      // drop any mockImplementation a previous test installed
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
  // A spawned child that stays running until release(hash) closes it (with exit code 0, or `code`).
  function makeHeldSpawns() {
    const pending: Array<{ args: string[]; close: (code: number) => void; kill: ReturnType<typeof vi.fn> }> = [];
    const killed: string[][] = [];
    mockSpawn.mockImplementation(((_cmd: string, args: string[]) => {
      const kill = vi.fn(() => killed.push(args));
      return {
        on: (ev: string, fn: (code: number) => void) => { if (ev === 'close') pending.push({ args, close: fn, kill }); },
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        kill,
      };
    }) as never);
    const forHash = (hash: string) => pending.findIndex((p) => p.args.some((a) => a.includes(`${path.sep}${hash}${path.sep}`)));
    return {
      killed,
      running: () => pending.length,
      runningHashes: () => pending.map((p) => p.args.join(' ')),
      has: (hash: string) => forHash(hash) >= 0,
      release: (hash: string, code = 0) => {
        const i = forHash(hash);
        if (i < 0) throw new Error(`no running step for ${hash}`);
        pending.splice(i, 1)[0].close(code);
      },
    };
  }

  const pipeline = (workers: number, stepTimeoutMs?: number) =>
    new GenerationPipelineService(tmpDir, '/fake/generator', '/fake/libbuilder', workers, stepTimeoutMs);
  const seedAll = async (svc: GenerationPipelineService, hashes: string[]) => {
    for (const h of hashes) await svc.seed(h, { width: [2, 0] }, '/fake/base.scad');
  };
  // For checking that something did NOT start: give in-flight fs work time to land first.
  const quiet = () => new Promise((r) => setTimeout(r, 50));

  it('runs at most maxWorkers jobs at once and starts the next when one finishes', async () => {
    const held = makeHeldSpawns();
    const capped = pipeline(2);
    await seedAll(capped, ['a', 'b', 'c', 'd']);
    await vi.waitFor(() => expect(held.running()).toBe(2));
    await quiet();
    expect(held.running()).toBe(2);
    expect(capped.backlog()).toEqual({ running: 2, queued: 2 });
    expect(await capped.getStatus('d')).toBe('pending');          // queued jobs still report pending

    held.release('a');                                            // a's STL step done -> its ortho render spawns
    await vi.waitFor(() => expect(held.has('a')).toBe(true));
    expect(capped.backlog()).toEqual({ running: 2, queued: 2 });  // still a + b, no third job
    for (let i = 0; i < 5; i++) {                                 // a's five renders
      await vi.waitFor(() => expect(held.has('a')).toBe(true));
      held.release('a');
    }
    await vi.waitFor(() => expect(held.has('c')).toBe(true));     // c took a's slot
    expect(held.has('d')).toBe(false);
    expect(capped.backlog()).toEqual({ running: 2, queued: 1 });
  });

  it('frees the slot when a job fails, so the queue keeps moving', async () => {
    const held = makeHeldSpawns();
    const capped = pipeline(1);
    await seedAll(capped, ['bad', 'next']);
    await vi.waitFor(() => expect(held.has('bad')).toBe(true));
    const failed = once(capped, 'generation:failed');
    held.release('bad', 1);                                       // OpenSCAD exits 1
    await failed;
    await vi.waitFor(() => expect(held.has('next')).toBe(true));
    expect(capped.backlog()).toEqual({ running: 1, queued: 0 });
  });

  it('kills a step that hangs past the timeout and frees its slot', async () => {
    const held = makeHeldSpawns();
    const capped = pipeline(1, 30);
    await seedAll(capped, ['hung', 'next']);
    const failed = once(capped, 'generation:failed');
    const [{ hash, error }] = await failed as [{ hash: string; error: string }];
    expect(hash).toBe('hung');
    expect(error).toMatch(/timed out after 30ms/);
    expect(held.killed).toHaveLength(1);
    await vi.waitFor(() => expect(held.has('next')).toBe(true));
  });

  it('runs a user customization before library seeds that are still queued', async () => {
    const held = makeHeldSpawns();
    const capped = pipeline(1);
    await seedAll(capped, ['lib1', 'lib2', 'lib3']);
    await capped.enqueue('user1', { width: [2, 0] }, '/fake/base.scad');
    await vi.waitFor(() => expect(held.has('lib1')).toBe(true));
    for (let i = 0; i < 6; i++) {                                 // lib1: STL + five renders
      await vi.waitFor(() => expect(held.has('lib1')).toBe(true));
      held.release('lib1');
    }
    await vi.waitFor(() => expect(held.running()).toBe(1));
    expect(held.runningHashes()[0]).toContain(path.join('custom', 'user1'));
  });

  it('moves a queued library seed forward when a user asks for the same hash', async () => {
    const held = makeHeldSpawns();
    const capped = pipeline(1);
    await seedAll(capped, ['lib1', 'lib2', 'lib3']);
    expect(await capped.enqueue('lib3', { width: [2, 0] }, '/fake/base.scad')).toBe('pending');
    expect(capped.backlog()).toEqual({ running: 1, queued: 2 });  // moved, not duplicated
    for (let i = 0; i < 6; i++) {
      await vi.waitFor(() => expect(held.has('lib1')).toBe(true));
      held.release('lib1');
    }
    await vi.waitFor(() => expect(held.running()).toBe(1));
    expect(held.runningHashes()[0]).toContain(path.join('library', 'lib3'));
  });

  it('does not queue a hash twice', async () => {
    makeHeldSpawns();
    const capped = pipeline(1);
    await seedAll(capped, ['lib1', 'lib2', 'lib2']);
    await capped.enqueue('user1', { width: [2, 0] }, '/fake/base.scad');
    await capped.enqueue('user1', { width: [2, 0] }, '/fake/base.scad');
    expect(capped.backlog()).toEqual({ running: 1, queued: 2 });
  });

  it('defaults to half the CPUs, at least one', () => {
    expect(GenerationPipelineService.defaultWorkers(4)).toBe(2);
    expect(GenerationPipelineService.defaultWorkers(1)).toBe(1);
    expect(GenerationPipelineService.defaultWorkers(9)).toBe(4);
  });
});
