import { z } from 'zod';

const booleanFromString = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true');

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3013),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  PUBLIC_ORIGIN: z.url().default('http://localhost:4200'),
  TRUSTED_PROXIES: z.string().default('127.0.0.1').transform((value) =>
    value.split(',').map((item) => item.trim()).filter(Boolean),
  ),
  DATABASE_URL: z.string().min(1).optional(),
  DATA_ENCRYPTION_KEY: z.string().min(1).optional(),
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(465),
  SMTP_SECURE: booleanFromString.default(true),
  SMTP_USER: z.string().optional(),
  SMTP_APP_PASSWORD_FILE: z.string().optional(),
  MAIL_FROM: z.string().optional(),
  LASTFM_API_KEY: z.string().min(1).optional(),
  HIRMOS_METADATA_MODE: z.enum(['legacy','independent']).default('legacy'),
  LISTENBRAINZ_TOKEN_FILE: z.string().min(1).optional(),
  GOOGLE_TRANSLATION_KEY_FILE:z.string().min(1).optional(),
  TRANSLATION_DAILY_CHARACTERS:z.coerce.number().int().min(1).max(10000).default(10000),
  MUSICBRAINZ_DATABASE_URL: z.string().min(1).optional(),
  HIRMOS_METADATA_REPORT_FILE: z.string().min(1).optional(),
  HIRMOS_CACHE_DIR: z.string().min(1).optional(),
  HIRMOS_CACHE_MAX_GB: z.coerce.number().positive().max(10_000).default(50),
  IMAGE_CACHE_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  CATALOG_SYNC_INTERVAL_HOURS: z.coerce.number().positive().max(24 * 30).default(1),
});

export type AppConfig = z.infer<typeof configSchema>;

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = configSchema.safeParse(source);
  if (!result.success) {
    const message = z.prettifyError(result.error);
    throw new Error(`Invalid Hirmos configuration:\n${message}`);
  }
  return result.data;
}
