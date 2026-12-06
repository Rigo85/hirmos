import { z } from 'zod';
import {biographyTranslationSchema} from '@hirmos/contracts';
import type { MetadataObservation } from './contracts.js';

const text = z.string().trim().min(1).max(4000);
const id = z.string().min(1).max(1000);
const url = z.string().max(4000).refine(value => {
  try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password; }
  catch { return false; }
});
const external = z.object({ namespace: text, kind: z.enum(['artist','recording']), id }).strict();
const local = z.object({ sourceId: z.uuid(), kind: z.enum(['artist','track']), id }).strict();
const provenance = z.object({
  provider: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
  observedAt: z.iso.datetime({ offset: true }),
  origin: z.object({ certainty: z.enum(['declared','inferred','unknown']), providers: z.array(text).max(100),
    evidence: z.array(text).max(100) }).strict(),
  attribution: z.array(z.object({ name: text, url: url.nullable(), license: text.nullable() }).strict()).max(100),
  persistence: z.enum(['allowed','review_required','disallowed']),
}).strict();
const schemas = {
  identity: z.array(z.object({ reference: external, name: text, aliases: z.array(text).max(500),
    discovery:z.array(z.object({kind:z.literal('credit'),creditedAs:text,localTrackId:id,recordingId:id,trackId:id.optional(),releaseId:id.optional(),creditPosition:z.number().int().nonnegative().optional(),creditId:z.number().int().nonnegative().optional(),trackPosition:z.number().int().nonnegative().optional(),mediumPosition:z.number().int().nonnegative().optional()}).strict()).max(30000).optional(),
    diagnosticSuggestions:z.array(z.object({localTrackId:id,recordingId:id,title:text,description:text.nullable(),durationMs:z.number().int().nonnegative().nullable(),sharedWords:z.array(text).max(100)}).strict()).max(20).optional(),
    relations:z.object({generation:text,links:z.array(z.object({artistId:id,type:text,url,ended:z.boolean()}).strict()).max(1000)}).strict().optional(),
    aliasDetails:z.array(z.object({name:text,type:text.nullable(),locale:text.nullable(),primary:z.boolean().nullable()}).strict()).max(500).optional(),
    attributes:z.object({type:text.nullable(),country:text.nullable(),description:text.nullable(),begin:text.nullable(),end:text.nullable()}).strict().optional(),
    ranking:z.object({strategy:text,queryKey:text,position:z.number().int().positive(),score:z.number().finite().nullable(),
      total:z.number().int().nonnegative(),seen:z.number().int().nonnegative(),complete:z.boolean(),boundaryScore:z.number().finite().nullable()}).strict().optional(),
    corroboration:z.object({comparisonComplete:z.boolean(),
      catalog:z.object({checkedTrackIds:z.array(id).max(10000),exhausted:z.boolean(),matches:z.array(z.object({
        localTrackId:id,recordingId:id,title:text,description:z.string().max(4000).nullable(),durationMs:z.number().finite().nonnegative().nullable(),
        release:z.object({id,title:text,date:z.string().nullable(),position:z.number().int().positive(),medium:z.number().int().positive(),
          mediumCount:z.number().int().positive(),trackCount:z.number().int().nonnegative(),artistNames:z.array(text).max(100)}).strict().optional()
      }).strict()).max(30000)}).strict().optional(),recordings:z.array(z.object({reference:external,title:text,
      durationMs:z.number().finite().nonnegative().nullable(),artistReferences:z.array(external).max(100),albums:z.array(text).max(100)}).strict()).max(1000),
      releases:z.array(z.object({namespace:text,id,title:text,complete:z.boolean(),mediumCount:z.number().int().positive(),
        tracks:z.array(z.object({reference:external,title:text,durationMs:z.number().finite().nonnegative().nullable(),
          artistReferences:z.array(external).max(100),albums:z.array(text).max(100),position:z.number().int().positive(),medium:z.number().int().positive()}).strict()).max(2000)
      }).strict()).max(8).optional(),
      documents:z.array(z.object({url,sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).max(200),
      reciprocalReferences:z.array(external).max(10)}).strict().optional(),
  }).strict()).min(1).max(10000),
  biography: z.object({ text: z.string().trim().min(1).max(200000), language: z.string().max(40).nullable(), url: url.nullable(),
    translation:biographyTranslationSchema.optional() }).strict().refine(value=>!value.translation||value.language===value.translation.targetLanguage),
  image: z.object({ locator: z.union([
    z.object({ kind: z.literal('source-cover'), sourceId: z.uuid(), coverArtId: id }).strict(),
    z.object({ kind: z.literal('remote-image'), url }).strict(),
  ]),alternatives:z.array(z.object({locator:z.union([
    z.object({kind:z.literal('source-cover'),sourceId:z.uuid(),coverArtId:id}).strict(),
    z.object({kind:z.literal('remote-image'),url}).strict(),
  ]),provenance}).strict()).max(8).optional() }).strict(),
  genres: z.array(z.object({ name: text, score: z.number().finite().nonnegative().nullable() }).strict()).min(1).max(500),
  related: z.array(z.object({ reference: z.union([external,local]), name: text }).strict()).min(1).max(1000),
  popular: z.object({ normalization: z.object({ policy: text,
    repeatedReferences: z.array(z.object({ reference: external, keptPosition: z.number().int().positive(),
      observations: z.array(z.object({ position: z.number().int().positive(), value: z.number().safe().nonnegative(),
        listeners: z.number().safe().nonnegative().nullable() }).strict()).min(2).max(10000),
    }).strict()).max(5000),
  }).strict().optional(), context: z.object({ metric: text, unit: text.nullable(), population: text.nullable(),
    period: text.nullable(), region: text.nullable(), limit: z.number().int().positive().nullable(), hasMore: z.boolean().nullable() }).strict(),
  entries: z.array(z.object({ position: z.number().int().positive(), value: z.number().finite().nonnegative().nullable(),
    issues: z.array(z.enum(['repeated_reference','artist_credit_unconfirmed'])).max(2),
    recording: z.object({ reference: z.union([
      z.object({ kind: z.literal('local'), value: local }).strict(),
      z.object({ kind: z.literal('external'), value: external }).strict(),
    ]), title: text, durationMs: z.number().finite().nonnegative().nullable(), album: text.nullable(),
    credits: z.array(z.object({ name: text.nullable(), reference: z.union([external,local]).nullable() }).strict()).max(100),
    version: z.object({ status: z.enum(['unverified','documented']), description: text.nullable() }).strict(),
    }).strict(),
  }).strict()).min(1).max(10000) }).strict(),
};

/** Validate before SQL; errors do not include the rejected content. */
export class MetadataEvidenceValidationError extends Error {
  constructor(public readonly capability:string,public readonly fields:readonly string[]){
    super('Invalid metadata evidence');this.name='MetadataEvidenceValidationError';
  }
}
export function validateObservation(observation: MetadataObservation, provider: string): void {
  const result = observation.result;
  if (result.status === 'found' || result.status === 'empty') {
    if (!provenance.safeParse(result.provenance).success || result.provenance.provider !== provider
      || Date.parse(result.provenance.observedAt) > Date.now() + 300000) throw new Error('Invalid metadata provenance');
  }
  if (result.status === 'found') {
    const parsed=schemas[observation.capability]?.safeParse(result.value);
    if(!parsed?.success)throw new MetadataEvidenceValidationError(observation.capability,
      parsed?.error.issues.slice(0,5).map(issue=>issue.path.map(String).join('.'))??['capability']);
    if(Buffer.byteLength(JSON.stringify(result))>8*1024*1024)throw new MetadataEvidenceValidationError(observation.capability,['payload_size']);
  }
  if (result.status === 'failed' && (!['authorization','configuration','rate_limited','temporary','invalid_response','permanent'].includes(result.reason)
    || result.diagnostic!==undefined&&!/^[a-z][a-z0-9_-]{0,79}$/.test(result.diagnostic)
    || (result.retryAt !== null && (!Number.isFinite(result.retryAt) || result.retryAt < 0 || result.retryAt > 8640000000000000)))) {
    throw new Error('Invalid metadata failure');
  }
  if (result.status === 'unresolved' && !['identity_required','identity_pending','ambiguous','incomplete','placeholder','link_redirect','unsupported_image'].includes(result.reason)) throw new Error('Invalid metadata uncertainty');
  if(result.status==='unresolved'&&result.retryAt!==undefined&&(!Number.isFinite(result.retryAt)||result.retryAt<0||result.reason!=='incomplete'))throw Error('Invalid continuation');
  if (!['found','empty','unresolved','failed','unsupported','disabled'].includes(result.status)) throw new Error('Invalid metadata outcome');
}
