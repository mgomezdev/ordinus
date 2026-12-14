import { basename, dirname } from 'node:path';
import type { Response } from 'express';

type SendFileOptions = NonNullable<Parameters<Response['sendFile']>[1]>;

/**
 * Send a file whose absolute path the server resolved and validated itself.
 *
 * Express 5 (send 1.x) refuses a path with a dot-segment anywhere in it, so a
 * data directory such as `~/.local/share/ordinus` or `app/e2e/.auth/runtime`
 * turned every image into a 404. Serving from the file's own directory as
 * `root` limits that check to the file name, which is server-generated.
 * Directory segments are no longer dot-checked, so callers must resolve and
 * contain the path themselves; never pass a user-chosen directory.
 */
export function sendResolvedFile(
  res: Response,
  absPath: string,
  options: Omit<SendFileOptions, 'root'> = {},
  callback?: (err?: Error) => void,
): void {
  const opts = { ...options, root: dirname(absPath) };
  if (callback) res.sendFile(basename(absPath), opts, callback);
  else res.sendFile(basename(absPath), opts);
}
