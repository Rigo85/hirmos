import {registerListenBrainzRoutes} from './routes/listenbrainz-routes.js';
import type {ListenBrainzService} from './scrobbling/listenbrainz-service.js';
import { access } from 'node:fs/promises';
import { basename, join } from 'node:path';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { AuthService } from './auth/auth-service.js';
import { RateLimiter } from './auth/rate-limiter.js';
import type { AuthRepository } from './auth/auth-repository.js';
import type { Database } from './db/database.js';
import type { AccountService } from './auth/account-service.js';
import type { MusicSourceService } from './music-source/music-source-service.js';
import type { AppConfig } from './config.js';
import { registerAuthRoutes } from './routes/auth-routes.js';
import { registerAccountRoutes } from './routes/account-routes.js';
import { registerHealthRoutes } from './routes/health-routes.js';
import { registerMusicSourceRoutes } from './routes/music-source-routes.js';
import type { CatalogSyncControl } from './cache/catalog-sync-coordinator.js';
import type { TopSongsRefreshControl } from './cache/top-songs-repository.js';
import { registerPlaylistRoutes } from './routes/playlist-routes.js';
import { registerSessionManagementRoutes } from './routes/session-management-routes.js';
import { registerBackupRoutes } from './routes/backup-routes.js';
import { registerDownloadRoutes } from './routes/download-routes.js';
import {registerOfflineListenRoutes} from './routes/offline-listen-routes.js';
import { registerAccountManagementRoutes } from './routes/account-management-routes.js';
import type { SessionRevocationNotifier } from './auth/session-revocation.js';

export interface BuildAppOptions {
  config: AppConfig;
  authRepository?: AuthRepository;
  authService?: AuthService;
  accountService?: AccountService;
  musicSourceService?: MusicSourceService;
  catalogSync?: CatalogSyncControl;
  topSongsRefresh?: TopSongsRefreshControl;
  database?: Database;
  revocations?: SessionRevocationNotifier;
  logger?: boolean;
  listenBrainz?:ListenBrainzService;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const app = fastify({
    logger: (options.logger ?? options.config.NODE_ENV !== 'test')
      ? {
          level: options.config.LOG_LEVEL,
          redact: ['req.headers.cookie', 'req.headers.authorization'],
          serializers: {
            req: (request) => ({
              method: request.method,
              url: request.url.split('?', 1)[0],
              hostname: request.hostname,
              remoteAddress: request.ip,
            }),
          },
        }
      : false,
    // Only the Hirmos tunnel peer may supply X-Forwarded-For. Fastify then
    // resolves request.ip from the chain written by the public Nginx edge.
    trustProxy: options.config.NODE_ENV === 'production'
      ? options.config.TRUSTED_PROXIES
      : false,
    requestIdHeader: false,
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        connectSrc: ["'self'", 'wss:'],
        fontSrc: ["'self'", 'data:'],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return;
    const origin = request.headers.origin;
    if (origin && origin !== options.config.PUBLIC_ORIGIN) {
      return reply.code(403).send({
        code: 'ORIGIN_NOT_ALLOWED',
        message: 'El origen de la solicitud no está permitido.',
        requestId: request.id,
      });
    }
  });

  await registerHealthRoutes(app, {
    database: options.database,
  });

  const authService = options.authService ?? (
    options.authRepository ? new AuthService(options.authRepository) : undefined
  );
  const rateLimiter = new RateLimiter();
  if (authService) {
    await registerAuthRoutes(app, {
      authService,
      config: options.config,
      rateLimiter,
    });
  } else {
    app.all('/api/auth/*', async (request, reply) =>
      reply.code(503).send({
        code: 'AUTH_NOT_CONFIGURED',
        message: 'La autenticación todavía no está configurada.',
        requestId: request.id,
      }),
    );
  }

  await registerListenBrainzRoutes(app,options.listenBrainz);
  await registerAccountRoutes(app, options.accountService, rateLimiter);
  await registerSessionManagementRoutes(app, options.config, options.database, options.revocations);
  await registerBackupRoutes(app, options.database);
  await registerDownloadRoutes(app, options.musicSourceService);
  await registerOfflineListenRoutes(app,options.database);
  await registerAccountManagementRoutes(app, options.config, options.database, options.accountService, rateLimiter, options.revocations);
  await registerPlaylistRoutes(app, options.database);
  await registerMusicSourceRoutes(
    app, options.musicSourceService, options.catalogSync, options.topSongsRefresh,
  );

  const webBuilt = await registerWebBuildIfAvailable(app);

  app.setNotFoundHandler(async (request, reply) => {
    const path = request.url.split('?')[0] ?? '/';
    if (request.url.startsWith('/api/') || request.url.startsWith('/health/') ||
        /\.(?:js|css|json|webmanifest|woff2?|ico|png|svg)$/.test(path)) {
      return reply.code(404).send({
        code: 'NOT_FOUND',
        message: 'No se encontró el recurso solicitado.',
        requestId: request.id,
      });
    }
    if (webBuilt && request.method === 'GET') {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({
      code: 'WEB_NOT_BUILT',
      message: 'El cliente web todavía no está disponible en este proceso.',
      requestId: request.id,
    });
  });
  return app;
}

async function registerWebBuildIfAvailable(app: FastifyInstance): Promise<boolean> {
  const root = join(process.cwd(), '../web/dist/web/browser');
  try {
    await access(root);
  } catch {
    return false;
  }
  await app.register(fastifyStatic, {
    root,
    setHeaders(response, path) {
      if (['index.html', 'ngsw.json', 'ngsw-worker.js', 'hirmos-worker.js', 'safety-worker.js', 'manifest.webmanifest'].includes(basename(path))) {
        response.header('Cache-Control', 'no-cache');
      }
    },
  });
  return true;
}
