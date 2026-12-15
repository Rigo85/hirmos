import type {FastifyInstance} from 'fastify';
import {listenBrainzConnectSchema,listenBrainzRenewSchema,listenBrainzRetrySchema} from '@hirmos/contracts';
import type {ListenBrainzService} from '../scrobbling/listenbrainz-service.js';
import {ListenBrainzError} from '../scrobbling/listenbrainz-client.js';
import {RateLimiter} from '../auth/rate-limiter.js';
import {requireAuthentication} from './auth-routes.js';
export async function registerListenBrainzRoutes(app:FastifyInstance,service?:ListenBrainzService):Promise<void>{
  const limiter=new RateLimiter();
  await app.register(async scope=>{
    scope.addHook('preHandler',async(request,reply)=>{
      reply.header('cache-control','no-store');const denied=requireAuthentication(request,reply);if(denied)return denied;
      if(!service)return reply.code(503).send({code:'LISTENBRAINZ_UNAVAILABLE'});
    });
    scope.get('/api/account/listenbrainz',async request=>service!.repository.status(request.authSession!.response.user.id));
    scope.post('/api/account/listenbrainz',{bodyLimit:2048},async(request,reply)=>{
      const userId=request.authSession!.response.user.id;
      const rate=limiter.take('listenbrainz-connect',userId,5,60000);
      if(!rate.allowed)return reply.code(429).header('retry-after',rate.retryAfterSeconds).send({code:'TRY_LATER'});
      const parsed=listenBrainzConnectSchema.safeParse(request.body);if(!parsed.success)return reply.code(400).send({code:'INVALID_REQUEST'});
      try{await service!.connect(userId,parsed.data.token);return await service!.repository.status(userId);}
      catch(error){
        if(error instanceof Error&&error.message==='ALREADY_CONNECTED')return reply.code(409).send({code:'ALREADY_CONNECTED'});
        if(error instanceof ListenBrainzError&&error.code==='authorization')return reply.code(400).send({code:'INVALID_TOKEN'});
        return reply.code(503).send({code:'LISTENBRAINZ_UNAVAILABLE'});
      }
    });
    scope.post('/api/account/listenbrainz/credential',{bodyLimit:2048},async(request,reply)=>{
      const userId=request.authSession!.response.user.id;
      const rate=limiter.take('listenbrainz-renew',userId,5,60000);
      if(!rate.allowed)return reply.code(429).header('retry-after',rate.retryAfterSeconds).send({code:'TRY_LATER'});
      const parsed=listenBrainzRenewSchema.safeParse(request.body);if(!parsed.success)return reply.code(400).send({code:'INVALID_REQUEST'});
      try{await service!.renew(userId,parsed.data.token,parsed.data.requestId);return await service!.repository.status(userId);}
      catch(error){
        if(error instanceof Error&&error.message==='ACCOUNT_MISMATCH')return reply.code(409).send({code:'ACCOUNT_MISMATCH'});
        if(error instanceof ListenBrainzError&&error.code==='authorization')return reply.code(400).send({code:'INVALID_TOKEN'});
        return reply.code(503).send({code:'LISTENBRAINZ_UNAVAILABLE'});
      }
    });
    scope.post('/api/account/listenbrainz/retry',{bodyLimit:1024},async(request,reply)=>{
      const userId=request.authSession!.response.user.id;
      const rate=limiter.take('listenbrainz-retry',userId,5,60000);
      if(!rate.allowed)return reply.code(429).header('retry-after',rate.retryAfterSeconds).send({code:'TRY_LATER'});
      const parsed=listenBrainzRetrySchema.safeParse(request.body);if(!parsed.success)return reply.code(400).send({code:'INVALID_REQUEST'});
      try{const recovered=await service!.repository.retryHeld(userId,parsed.data.requestId);return {recovered,status:await service!.repository.status(userId)};}
      catch(error){if(error instanceof Error&&error.message==='CONNECTION_INACTIVE')return reply.code(409).send({code:'CONNECTION_INACTIVE'});throw error;}
    });
    scope.delete('/api/account/listenbrainz',async(request,reply)=>{await service!.repository.disconnect(request.authSession!.response.user.id);return reply.code(204).send();});
  });
}
