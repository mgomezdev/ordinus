import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { config } from '../config.js';
import { logger } from '../logger.js';

const PYTHON_CMD = process.platform === 'win32' ? 'python' : 'python3';

export type GenerationStatus = 'pending' | 'complete' | 'failed' | 'not-found';

/** A generation step (OpenSCAD or one render) that runs longer than this is killed, so it cannot hold a worker slot forever. */
export const DEFAULT_STEP_TIMEOUT_MS = 10 * 60_000;

function runPython(args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(PYTHON_CMD, args);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${args[0]} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        if (stdout.trim()) logger.debug({ script: path.basename(args[0]), output: stdout.trim() }, 'python stdout');
        resolve();
      } else {
        reject(new Error(`${args[0]} exited ${code}: ${stderr.trim()}`));
      }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

interface QueuedJob {
  hash: string;
  start: () => Promise<void>;
}

/**
 * Each job runs OpenSCAD and five renders. At most `maxWorkers` run at once: a fresh install seeds every library
 * item on boot (~75 jobs), and running them all at once saturates the CPU for minutes, slowing user STL uploads
 * from seconds to more than a minute. User customizations queue ahead of library seeds (a user asking for a hash that
 * is still queued as a seed moves it forward); a steady stream of customizations can delay seeds, which only costs
 * library thumbnails time. In a CPU-quota-limited container set MAX_GENERATION_WORKERS: the CPU count may not reflect
 * the quota.
 */
export class GenerationPipelineService extends EventEmitter {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly generatedDir: string;
  private readonly generatorDir: string;
  private readonly libraryBuilderDir: string;
  private readonly maxWorkers: number;
  private running = 0;
  private readonly customQueue: QueuedJob[] = [];
  private readonly libraryQueue: QueuedJob[] = [];
  /** Hashes a user asked for while their seed was being reserved but not yet queued. */
  private readonly promoted = new Set<string>();
  private readonly stepTimeoutMs: number;

  static defaultWorkers(cpus = os.availableParallelism()): number {
    return Math.max(1, Math.floor(cpus / 2));
  }

  constructor(
    generatedDir: string,
    generatorDir: string,
    libraryBuilderDir: string,
    maxWorkers = GenerationPipelineService.defaultWorkers(),
    stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  ) {
    super();
    this.generatedDir = generatedDir;
    this.generatorDir = generatorDir;
    this.libraryBuilderDir = libraryBuilderDir;
    this.maxWorkers = Math.max(1, maxWorkers);
    this.stepTimeoutMs = stepTimeoutMs;
  }

  backlog(): { running: number; queued: number } {
    return { running: this.running, queued: this.customQueue.length + this.libraryQueue.length };
  }

  /** Hash of the job that starts next, if any. */
  nextQueued(): string | undefined {
    return (this.customQueue[0] ?? this.libraryQueue[0])?.hash;
  }

  async getStatus(hash: string): Promise<GenerationStatus> {
    if (this.jobs.has(hash)) return 'pending';
    return this.checkDisk(hash);
  }

  private async checkDisk(hash: string): Promise<GenerationStatus> {
    for (const subdir of ['library', 'custom'] as const) {
      const dir = path.join(this.generatedDir, subdir, hash);
      try {
        await fs.access(path.join(dir, 'ortho.png'));
        return 'complete';
      } catch { /* not here */ }
      try {
        await fs.access(path.join(dir, 'error.txt'));
        return 'failed';
      } catch { /* not here */ }
      try {
        await fs.access(dir);
        return 'pending';
      } catch { /* not here */ }
    }
    return 'not-found';
  }

  /** Enqueue a user customization into custom/. Returns immediately with status. */
  async enqueue(
    hash: string,
    params: Record<string, unknown>,
    baseModelPath: string,
  ): Promise<GenerationStatus> {
    if (this.jobs.has(hash)) {
      this.promote(hash);
      return 'pending';
    }
    // Reserve the slot synchronously to prevent concurrent duplicates
    this.jobs.set(hash, Promise.resolve());

    const current = await this.checkDisk(hash);
    if (current === 'complete') {
      this.jobs.delete(hash);
      return 'complete';
    }
    // Always retry failed jobs — prior failure may have been transient
    if (current === 'failed') {
      await this.clearError(hash, 'custom');
    }

    this.startJob(hash, params, baseModelPath, 'custom');
    return 'pending';
  }

  /** Seed a library item into library/. Returns immediately. */
  async seed(
    hash: string,
    params: Record<string, unknown>,
    baseModelPath: string,
  ): Promise<void> {
    if (this.jobs.has(hash)) return;
    // Reserve the slot synchronously to prevent concurrent duplicates
    this.jobs.set(hash, Promise.resolve());

    const current = await this.checkDisk(hash);
    if (current === 'complete') {
      this.jobs.delete(hash);
      return;
    }
    // Always retry failed jobs — prior failure may have been transient
    if (current === 'failed') {
      await this.clearError(hash, 'library');
    }

    this.startJob(hash, params, baseModelPath, 'library');
  }

  /** Move a queued library seed ahead of the other seeds, now that a user is waiting on it. */
  private promote(hash: string): void {
    const i = this.libraryQueue.findIndex((job) => job.hash === hash);
    if (i >= 0) this.customQueue.push(...this.libraryQueue.splice(i, 1));
    else if (!this.customQueue.some((job) => job.hash === hash)) this.promoted.add(hash);
  }

  private async clearError(hash: string, subdir: 'library' | 'custom'): Promise<void> {
    const errorFile = path.join(this.generatedDir, subdir, hash, 'error.txt');
    try { await fs.unlink(errorFile); } catch { /* ok if already gone */ }
  }

  private startJob(
    hash: string,
    params: Record<string, unknown>,
    baseModelPath: string,
    subdir: 'library' | 'custom',
  ): void {
    const job = new Promise<void>((resolve) => {
      const start = () => this.runJob(hash, params, baseModelPath, subdir)
        .catch((err) => {
          // runJob catches its own errors internally, but guard here too so a
          // stray rejection can never become an unhandled promise rejection.
          const msg = err instanceof Error ? err.message : String(err);
          logger.error({ hash, subdir, err: msg }, 'generation: unhandled job rejection');
        })
        .finally(() => {
          this.jobs.delete(hash);
          this.promoted.delete(hash);
          this.running--;
          resolve();
          this.pump();
        });
      const urgent = subdir === 'custom' || this.promoted.has(hash);
      (urgent ? this.customQueue : this.libraryQueue).push({ hash, start });
    });
    this.jobs.set(hash, job);
    this.pump();
  }

  private pump(): void {
    while (this.running < this.maxWorkers) {
      const next = this.customQueue.shift() ?? this.libraryQueue.shift();
      if (!next) return;
      this.running++;
      void next.start();
    }
  }

  private async runJob(
    hash: string,
    params: Record<string, unknown>,
    baseModelPath: string,
    subdir: 'library' | 'custom',
  ): Promise<void> {
    const dir = path.join(this.generatedDir, subdir, hash);
    const paramsFile = path.join(dir, 'params.json');
    const stlFile = path.join(dir, 'bin.stl');
    const generateScript = path.join(this.generatorDir, 'generate_bin.py');
    const stlToPngScript = path.join(this.libraryBuilderDir, 'stl_to_png.py');

    try {
      await fs.mkdir(dir, { recursive: true });
      logger.info({ hash, subdir }, 'generation: rendering STL');
      await fs.writeFile(paramsFile, JSON.stringify(params));
      await runPython([generateScript, paramsFile, '--output', stlFile, '--model', baseModelPath], this.stepTimeoutMs);

      logger.info({ hash, subdir }, 'generation: STL ready, rendering thumbnails');
      const orthoPng = path.join(dir, 'ortho.png');
      await runPython([stlToPngScript, stlFile, '--orthographic', '-o', orthoPng], this.stepTimeoutMs);
      for (const rotation of [0, 90, 180, 270]) {
        await runPython([
          stlToPngScript, stlFile,
          '-p', '--rotate', String(rotation),
          '-o', path.join(dir, `perspective_${rotation}.png`),
        ], this.stepTimeoutMs);
      }

      logger.info({ hash, subdir }, 'generation: complete');
      this.emit('generation:complete', { hash });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ hash, subdir, err: msg }, 'generation: failed');
      await fs.writeFile(path.join(dir, 'error.txt'), msg).catch(() => {});
      this.emit('generation:failed', { hash, error: msg });
    }
  }
}

export const generationPipeline = new GenerationPipelineService(
  config.GENERATED_STL_DIR,
  config.GRIDFINITY_GENERATOR_DIR,
  config.LIBRARY_BUILDER_DIR,
  config.MAX_GENERATION_WORKERS,
);
