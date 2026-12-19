import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().default(3001),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DB_PATH: z.string().default('./data/gridfinity.db'),
  IMAGE_DIR: z.string().default('./data/images'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  USER_STL_DIR: z.string().default('./data/user-stls'),
  USER_STL_IMAGE_DIR: z.string().default('./data/user-stl-images'),
  MAX_STL_WORKERS: z.coerce.number().default(2),
  // Concurrent library/custom bin generations (OpenSCAD + renders); unset = half the CPUs, at least one.
  MAX_GENERATION_WORKERS: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().positive().optional()),
  PYTHON_SCRIPT_DIR: z.string().default('./scripts/py'),
  GRIDFINITY_GENERATOR_DIR: z.string().default('../generator'),
  GENERATED_STL_DIR: z.string().default('./data/generated'),
  THUMBNAIL_DIR: z.string().default('./data/thumbnails'),
  LIBRARY_BUILDER_DIR: z.string().default('../tools/library-builder'),
  PUBLIC_URL: z.string().default('http://localhost:3001'),
  AUTH_COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  ADMIN_SETUP_PASSWORD_FILE: z.string().optional(),
});

export type Config = z.infer<typeof envSchema>;
export const config = envSchema.parse(process.env);
