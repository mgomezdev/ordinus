import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { sendResolvedFile } from './sendFile.js';

let tmpDir: string;
let dotDir: string;

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'send-file-'));
  dotDir = path.join(tmpDir, '.hidden', 'images');
  await fs.mkdir(dotDir, { recursive: true });
  await fs.writeFile(path.join(dotDir, 'photo.txt'), 'photo-bytes');
  await fs.writeFile(path.join(dotDir, '.secret'), 'nope');
});

afterAll(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function appFor(file: () => string, withCallback: boolean) {
  const app = express();
  app.get('/f', (_req, res, next) => {
    if (!withCallback) { sendResolvedFile(res, file(), { cacheControl: false }); return; }
    sendResolvedFile(res, file(), { cacheControl: false }, err => {
      if (err && !res.headersSent) res.status(418).send('callback saw the error');
      else if (err) next(err);
    });
  });
  return app;
}

describe('sendResolvedFile', () => {
  it('serves a file that lives under a dot-directory', async () => {
    const res = await request(appFor(() => path.join(dotDir, 'photo.txt'), false)).get('/f');
    expect(res.status).toBe(200);
    expect(res.text).toBe('photo-bytes');
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('passes options and serves through the callback form', async () => {
    const res = await request(appFor(() => path.join(dotDir, 'photo.txt'), true)).get('/f');
    expect(res.status).toBe(200);
    expect(res.text).toBe('photo-bytes');
  });

  it('still refuses a dot-file name and reports it to the callback', async () => {
    const res = await request(appFor(() => path.join(dotDir, '.secret'), true)).get('/f');
    expect(res.status).toBe(418);
  });

  it('falls through to a 404 for a missing file without a callback', async () => {
    const res = await request(appFor(() => path.join(dotDir, 'missing.txt'), false)).get('/f');
    expect(res.status).toBe(404);
  });
});
