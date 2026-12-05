import type {Database} from '../../db/database.js';
import type {GenreEvidence} from '../tag-provider.js';
import {normalizeTag,resolveGenres} from '../tag-resolution.js';
import type {MetadataValues,Provenance} from './contracts.js';
import {catalogTransaction,CatalogContextChanged,type PreparedArtist} from './catalog-context.js';
import {eligible} from './enrichment-repository.js';

type Tx=Pick<Database,'query'>;
export interface GenreRule {provider:string;baseWeight:number;voteWeight:number;maxWeight:number}
interface GenreSource {provider:string;basis:'catalog'|'legacy'|'provider';evidence:GenreEvidence[];
  provenance:Provenance|null;validatedAt:string|null;rule:GenreRule|null}
export interface GenreSelection {value:{tags:ReturnType<typeof resolveGenres>};sources:GenreSource[]}
interface SelectionRow {revision:string;identity_hash:string;selected:GenreSelection;previous:GenreSelection|null;
  previous_identity_hash:string|null;previous_until:Date|null;publication_paused:boolean}
interface EvidenceRow {provider:string;positive:{value:MetadataValues['genres'];provenance:Provenance};last_success_at:Date;allowed_origins:string[]}
export type GenrePublication='published'|'validated'|'retained'|'paused';

/** Preserve classified legacy evidence; new providers supply genres, not raw social
 * tags. Scores enter the resolver only through an explicit, bounded calibration.
 */
export class GenreRepository {
  public constructor(private readonly db:Database){}
  public async publish(p:PreparedArtist,key:string,rules:readonly GenreRule[]):Promise<GenrePublication>{
    if(!/^[a-f0-9]{64}$/.test(key)||rules.length>32||new Set(rules.map(r=>r.provider)).size!==rules.length
      ||rules.some(r=>!/^[a-z][a-z0-9-]{1,63}$/.test(r.provider)||r.provider==='hirmos-catalog'
        ||[r.baseWeight,r.voteWeight,r.maxWeight].some(n=>!Number.isFinite(n)||n<0||n>500)||r.maxWeight<r.baseWeight))throw Error('Invalid genre policy');
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      await tx.query('SELECT provider FROM metadata_enrichment_providers WHERE source_id=$1 ORDER BY provider FOR UPDATE',[p.sourceId]);
      const target=await currentTarget(tx,p),current=await selected(tx,p);
      const sameIdentity=current?.identity_hash===target.identity_hash;
      if(sameIdentity&&current.publication_paused)return 'paused';
      const aliases=await readAliases(tx),sources=new Map<string,GenreSource>();
      // No legacy observation is marked newly validated, including disabled providers.
      // Import legacy history once. After an identity correction it must not be
      // reintroduced by a later refresh under the new identity.
      if(!current)for(const s of await legacySources(tx,p))sources.set(s.provider,s);
      if(sameIdentity)for(const s of current.selected.sources)sources.set(s.provider,s);
      const local=await catalogGenres(tx,p,aliases);
      if(local.evidence.length)sources.set(local.provider,local);
      // The catalog source supersedes the former OpenSubsonic-derived weights,
      // including when only the last non-empty catalog observation remains.
      if(sources.has(local.provider))sources.delete('opensubsonic');
      const candidates=(await tx.query<EvidenceRow>(`SELECT e.provider,e.positive,e.last_success_at,p.allowed_origins
        FROM metadata_enrichment_evidence e JOIN metadata_enrichment_providers p USING(source_id,provider)
        WHERE e.source_id=$1 AND e.remote_artist_id=$2 AND e.capability='genres' AND e.context_key=$3
          AND e.last_outcome='found' AND e.positive IS NOT NULL AND e.positive_identity_hash=$4
          AND e.positive_expires_at>clock_timestamp() AND e.attempt_target_revision=$5::bigint
          AND e.attempt_provider_revision=p.revision AND 'genres'=ANY(p.capabilities)`,
      [p.sourceId,p.artistId,key,target.identity_hash,p.revision])).rows;
      for(const rule of rules){
        const candidate=candidates.find(c=>c.provider===rule.provider);
        if(!candidate||!eligible(candidate.positive.provenance,candidate.allowed_origins))continue;
        const evidence:GenreEvidence[]=candidate.positive.value.map(g=>({provider:rule.provider,rawName:g.name,
          normalizedName:normalizeTag(g.name,aliases),category:'genre',score:Math.min(rule.maxWeight,rule.baseWeight+(g.score??0)*rule.voteWeight)}));
        if(!evidence.length)continue;
        sources.set(rule.provider,{provider:rule.provider,basis:'provider',evidence,rule:{...rule},
          provenance:candidate.positive.provenance,validatedAt:candidate.last_success_at.toISOString()});
      }
      const ordered=[...sources.values()].sort((a,b)=>a.provider.localeCompare(b.provider));
      const tags=resolveGenres(distinctEvidence(ordered.flatMap(s=>s.evidence)));
      if(!tags.length)return 'retained';
      const next:GenreSelection={value:{tags},sources:ordered};
      if(sameIdentity&&canonical(next)===canonical(current.selected))return 'retained';
      const unchanged=sameIdentity&&content(next)===content(current.selected);
      if(unchanged){
        await tx.query(`UPDATE metadata_enrichment_selections SET selected=$3,revision=revision+1
          WHERE source_id=$1 AND remote_artist_id=$2 AND capability='genres'`,[p.sourceId,p.artistId,JSON.stringify(next)]);
        return 'validated';
      }
      const previous=current?.selected??await legacy(tx,p);
      await tx.query(`INSERT INTO metadata_enrichment_selections
        (source_id,remote_artist_id,capability,identity_hash,selected,previous,previous_identity_hash,previous_until)
        VALUES ($1,$2,'genres',$3,$4,$5,$6,CASE WHEN $5::jsonb IS NULL THEN NULL ELSE clock_timestamp()+interval '30 days' END)
        ON CONFLICT(source_id,remote_artist_id,capability) DO UPDATE SET revision=metadata_enrichment_selections.revision+1,
          identity_hash=EXCLUDED.identity_hash,selected=EXCLUDED.selected,previous=EXCLUDED.previous,
          previous_identity_hash=EXCLUDED.previous_identity_hash,previous_until=EXCLUDED.previous_until,
          publication_paused=false,published_at=clock_timestamp()`,
      [p.sourceId,p.artistId,target.identity_hash,JSON.stringify(next),previous?JSON.stringify(previous):null,previous?current?.identity_hash??target.identity_hash:null]);
      await project(tx,p,next);return 'published';
    });
  }
  public async read(p:PreparedArtist){
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p),stored=await selected(tx,p);
      if(stored&&stored.identity_hash!==target.identity_hash)return null;
      const value=stored?.selected??await legacy(tx,p);if(!value)return null;
      const local=await catalogGenres(tx,p,await readAliases(tx));
      return {kind:stored?'selected' as const:'legacy' as const,revision:stored?.revision??null,selection:value,
        tags:value.value.tags.map(t=>{const ref=local.evidence.find(e=>e.normalizedName.toLowerCase()===t.name.toLowerCase());
          return {name:t.name,browsable:!!ref,reference:ref?.rawName??null};})};
    });
  }
  public async restore(p:PreparedArtist,revision:string):Promise<boolean>{
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p),stored=await selected(tx,p);
      if(!stored||stored.revision!==revision||!stored.previous?.value.tags.length||stored.previous_identity_hash!==target.identity_hash
        ||!stored.previous_until||stored.previous_until.getTime()<=Date.now())return false;
      await tx.query(`UPDATE metadata_enrichment_selections SET selected=previous,identity_hash=previous_identity_hash,
        previous=selected,previous_identity_hash=identity_hash,previous_until=clock_timestamp()+interval '30 days',
        publication_paused=true,revision=revision+1,published_at=clock_timestamp()
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='genres'`,[p.sourceId,p.artistId]);
      await project(tx,p,stored.previous);return true;
    });
  }
  public async resume(p:PreparedArtist,revision:string):Promise<boolean>{
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p);
      return !!(await tx.query(`UPDATE metadata_enrichment_selections SET publication_paused=false,revision=revision+1
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='genres' AND revision=$3::bigint AND identity_hash=$4 RETURNING 1`,
      [p.sourceId,p.artistId,revision,target.identity_hash])).rowCount;
    });
  }
}
async function readAliases(tx:Tx){return new Map((await tx.query<{alias_key:string;canonical_name:string}>(
  'SELECT alias_key,canonical_name FROM metadata_tag_aliases')).rows.map(r=>[r.alias_key,r.canonical_name]));}
async function catalogGenres(tx:Tx,p:PreparedArtist,aliases:Map<string,string>):Promise<GenreSource>{
  const albums=(await tx.query<{genres:string[]}>(`SELECT genres FROM catalog_albums WHERE source_id=$1
    AND remote_artist_id=ANY($2::text[]) AND missing_since IS NULL ORDER BY remote_album_id`,[p.sourceId,p.context.memberIds])).rows;
  const counts=new Map<string,{raw:string;name:string;count:number}>();
  for(const album of albums){const seen=new Set<string>();for(const raw of album.genres){
    const name=normalizeTag(raw,aliases),key=name.toLowerCase();if(!name||seen.has(key))continue;seen.add(key);
    const old=counts.get(key);if(old){old.count++;if(raw<old.raw)old.raw=raw;}else counts.set(key,{raw,name,count:1});
  }}
  return {provider:'hirmos-catalog',basis:'catalog',provenance:null,validatedAt:null,rule:null,
    evidence:[...counts.values()].sort((a,b)=>a.name.localeCompare(b.name)).map(g=>({provider:'hirmos-catalog',rawName:g.raw,
      normalizedName:g.name,category:'genre',score:100+Math.min(70,g.count*10)}))};
}
async function legacySources(tx:Tx,p:PreparedArtist):Promise<GenreSource[]>{
  const rows=(await tx.query<{provider:string;raw_name:string;normalized_name:string;score:number}>(`SELECT provider,raw_name,normalized_name,score
    FROM metadata_tag_evidence WHERE source_id=$1 AND entity_type='artist' AND remote_entity_id=ANY($2::text[]) AND category='genre'
    ORDER BY provider,normalized_name,raw_name,score DESC`,[p.sourceId,p.context.memberIds])).rows;
  const sources=new Map<string,GenreEvidence[]>();
  for(const r of rows){const list=sources.get(r.provider)??[];list.push({provider:r.provider,rawName:r.raw_name,normalizedName:r.normalized_name,category:'genre',score:r.score});sources.set(r.provider,list);}
  return [...sources].map(([provider,evidence])=>({provider,basis:'legacy',provenance:null,validatedAt:null,rule:null,evidence:distinctEvidence(evidence)}));
}
function distinctEvidence(items:readonly GenreEvidence[]):GenreEvidence[]{
  const result=new Map<string,GenreEvidence>();
  for(const item of items){const key=JSON.stringify([item.provider,item.normalizedName.toLowerCase()]),old=result.get(key);
    if(!old||item.score>old.score||item.score===old.score&&item.rawName<old.rawName)result.set(key,item);}
  return [...result.values()].sort((a,b)=>a.provider.localeCompare(b.provider)||a.normalizedName.localeCompare(b.normalizedName));
}
async function legacy(tx:Tx,p:PreparedArtist):Promise<GenreSelection|null>{
  const rows=(await tx.query<{tag_name:string;tag_slug:string;score:number;evidence:GenreEvidence[]}>(`SELECT tag_name,tag_slug,score,evidence FROM resolved_entity_tags
    WHERE source_id=$1 AND entity_type='artist' AND remote_entity_id=$2 ORDER BY rank`,[p.sourceId,p.artistId])).rows;
  return rows.length?{value:{tags:rows.map(r=>({name:r.tag_name,slug:r.tag_slug,score:r.score,evidence:r.evidence}))},sources:await legacySources(tx,p)}:null;
}
async function project(tx:Tx,p:PreparedArtist,s:GenreSelection){
  await tx.query("DELETE FROM resolved_entity_tags WHERE source_id=$1 AND entity_type='artist' AND remote_entity_id=$2",[p.sourceId,p.artistId]);
  await tx.query(`INSERT INTO resolved_entity_tags(source_id,entity_type,remote_entity_id,tag_name,tag_slug,score,rank,evidence)
    SELECT $1,'artist',$2,t.name,t.slug,t.score,t.rank,t.evidence FROM jsonb_to_recordset($3::jsonb)
      t(name text,slug text,score double precision,rank integer,evidence jsonb)`,
  [p.sourceId,p.artistId,JSON.stringify(s.value.tags.map((t,i)=>({...t,rank:i+1})))]);
}
async function currentTarget(tx:Tx,p:PreparedArtist){const r=(await tx.query<{revision:string;identity_hash:string}>(
  'SELECT revision::text,identity_hash FROM metadata_enrichment_targets WHERE source_id=$1 AND remote_artist_id=$2 FOR UPDATE',[p.sourceId,p.artistId])).rows[0];
  if(!r||r.revision!==p.revision)throw new CatalogContextChanged();return r;}
async function selected(tx:Tx,p:PreparedArtist){return (await tx.query<SelectionRow>(`SELECT revision::text,identity_hash,selected,previous,
  previous_identity_hash,previous_until,publication_paused FROM metadata_enrichment_selections
  WHERE source_id=$1 AND remote_artist_id=$2 AND capability='genres' FOR UPDATE`,[p.sourceId,p.artistId])).rows[0];}
function canonical(v:unknown):string{const sort=(x:unknown):unknown=>Array.isArray(x)?x.map(sort):x&&typeof x==='object'
  ?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,sort(v)])):x;return JSON.stringify(sort(v));}
function content(s:GenreSelection){return canonical({...s,sources:s.sources.map(({validatedAt:_,provenance,...rest})=>{
  if(!provenance)return {...rest,provenance:null};const {observedAt:__,...p}=provenance;return {...rest,provenance:p};})});}
