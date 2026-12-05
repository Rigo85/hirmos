import {createHash,randomUUID} from 'node:crypto';
import type {Database} from '../../db/database.js';
import {catalogTransaction,transactionDatabase} from './catalog-context.js';
import {artistUnionKey} from './artist-name-normalization.js';
import {identityPlaceholder,normalizeIdentityText} from './identity-catalog-policy.js';

type Member={remote_artist_id:string;canonical_artist_id:string;linked_by:string;preferred_for_navigation:boolean};
type Artist={remote_artist_id:string;name:string;canonical_artist_id:string|null};
const ordered=(a:string,b:string)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const pair=(a:string,b:string)=>[a,b].sort(ordered);
const policy='normalized-artist-name-v1';
const membership=(rows:Member[])=>JSON.stringify(rows.map(m=>[m.remote_artist_id,m.canonical_artist_id,m.linked_by,m.preferred_for_navigation]));

/** Local catalog identity only. All writes share the catalog's exclusive gate.
 * No external lookup, metadata publication, or track/album mutation. */
export class ArtistUnions {
 constructor(private readonly db:Database){}
 async reconcile(sourceId:string,allowedIds?:readonly string[]){
  const snapshot=await this.snapshot(sourceId,allowedIds);
  if((await this.db.query('SELECT 1 FROM artist_union_scan_state WHERE source_id=$1 AND fingerprint=$2',[sourceId,snapshot.fingerprint])).rowCount)return {united:0};
  const hints=suggestPairs(snapshot.artists,allowedIds);
  return catalogTransaction(this.db,sourceId,null,async tx=>{
   const db=transactionDatabase(tx),service=new ArtistUnions(db);
   const now=await service.snapshot(sourceId,allowedIds);
   if(now.fingerprint!==snapshot.fingerprint)throw Error('Artist union input changed; retry reconciliation');
   const artists=now.artists;
   await tx.query("SELECT set_config('hirmos.union_change','automatic',true)");
   const groups=new Map<string,Artist[]>();
   for(const a of artists){const key=artistUnionKey(a.name);
    if(key&&!identityPlaceholder(a.name))groups.set(key,[...(groups.get(key)??[]),a]);}
   let united=0;
   for(const [key,group] of groups){
    if(group.length<2||allowedIds&&group.some(a=>!allowedIds.includes(a.remote_artist_id)))continue;
    const ids=group.map(a=>a.remote_artist_id),canonicals=[...new Set(group.flatMap(a=>a.canonical_artist_id?[a.canonical_artist_id]:[]))];
    if(canonicals.length===1&&group.every(a=>a.canonical_artist_id))continue;
    if(canonicals.length>1){await service.proposeGroup(sourceId,ids,'different_canonical_groups',{key});continue;}
    const before=canonicals.length?await service.members(sourceId,canonicals[0]!):[];
    const allIds=[...new Set([...ids,...before.map(m=>m.remote_artist_id)])].sort(ordered);
    if(allowedIds&&allIds.some(id=>!allowedIds.includes(id)))continue;
    const separated=(await tx.query(`SELECT 1 FROM artist_union_separations WHERE source_id=$1
      AND left_id=ANY($2::text[]) AND right_id=ANY($2::text[]) LIMIT 1`,[sourceId,allIds])).rowCount;
    if(separated)continue;
    // A contradictory protected decision needs review, not an automatic merge.
    const manual=(await tx.query<{namespace:string;external_id:string}>(`SELECT DISTINCT l.namespace,l.external_id FROM metadata_artist_identity_links l
      JOIN metadata_artist_identity_reviews r ON r.request_id=l.review_id WHERE l.source_id=$1
      AND l.remote_artist_id=ANY($2::text[]) AND l.state='confirmed'
      AND r.reviewer NOT LIKE 'automatic:%'`,[sourceId,allIds])).rows;
    if(new Set(manual.map(l=>l.namespace)).size<manual.length){await service.proposeGroup(sourceId,ids,'manual_identity_conflict',{key});continue;}
    const canonical=canonicals[0]??(await tx.query<{id:string}>('INSERT INTO canonical_artists(display_name) VALUES($1) RETURNING id',[group[0]!.name])).rows[0]!.id;
    await service.suspendAutomatic(sourceId,allIds);
    await tx.query(`INSERT INTO canonical_artist_members(canonical_artist_id,source_id,remote_artist_id,linked_by)
      SELECT $1,$2,id,'normalized-name' FROM unnest($3::text[]) id ON CONFLICT(source_id,remote_artist_id) DO NOTHING`,[canonical,sourceId,ids]);
    await service.propagatePauses(sourceId,allIds);
    const after=await service.members(sourceId,canonical);
    await tx.query(`INSERT INTO artist_union_audit(source_id,canonical_id,normalized_key,policy,members_before,members_after)
      VALUES($1,$2,$3,$4,$5,$6)`,[sourceId,canonical,key,policy,JSON.stringify(before),JSON.stringify(after)]);
    for(const a of group)a.canonical_artist_id=canonical;
    united++;
   }
   await tx.query("SELECT set_config('hirmos.union_change','',true)");
   await service.refreshNameReviews(sourceId,allowedIds);
   for(const [a,b,reason] of hints)await service.propose(sourceId,a.remote_artist_id,b.remote_artist_id,reason,{names:[a.name,b.name]});
   await tx.query(`UPDATE artist_union_proposals p SET active=false WHERE p.source_id=$1 AND active AND reason<>'normalized_name_changed' AND (
    NOT EXISTS(SELECT 1 FROM catalog_artists a WHERE a.source_id=p.source_id AND a.remote_artist_id=p.left_id AND a.missing_since IS NULL)
    OR NOT EXISTS(SELECT 1 FROM catalog_artists a WHERE a.source_id=p.source_id AND a.remote_artist_id=p.right_id AND a.missing_since IS NULL)
    OR EXISTS(SELECT 1 FROM canonical_artist_members a JOIN canonical_artist_members b USING(source_id,canonical_artist_id)
     WHERE a.source_id=p.source_id AND a.remote_artist_id=p.left_id AND b.remote_artist_id=p.right_id))`,[sourceId]);
   const end=await service.snapshot(sourceId,allowedIds);
   await tx.query(`INSERT INTO artist_union_scan_state(source_id,fingerprint) VALUES($1,$2)
    ON CONFLICT(source_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint`,[sourceId,end.fingerprint]);
   return {united};
  },true);
 }
 private async snapshot(source:string,scope?:readonly string[]){
  const row=(await this.db.query<{artists:Artist[];input:unknown}>(`SELECT
   (SELECT COALESCE(jsonb_agg(to_jsonb(a) ORDER BY a.remote_artist_id COLLATE "C"),'[]') FROM (
    SELECT a.remote_artist_id,a.name,m.canonical_artist_id FROM catalog_artists a LEFT JOIN canonical_artist_members m USING(source_id,remote_artist_id)
    WHERE a.source_id=$1 AND a.missing_since IS NULL) a) artists,
   jsonb_build_array(
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.remote_artist_id COLLATE "C") FROM (SELECT remote_artist_id,name,missing_since FROM catalog_artists WHERE source_id=$1) a),
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY remote_artist_id COLLATE "C") FROM canonical_artist_members m WHERE source_id=$1),
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY left_id COLLATE "C",right_id COLLATE "C") FROM artist_union_separations d WHERE source_id=$1),
    (SELECT jsonb_agg(jsonb_build_array(l.remote_artist_id,l.namespace,l.external_id,l.state,l.review_id) ORDER BY l.remote_artist_id,l.namespace)
      FROM metadata_artist_identity_links l JOIN metadata_artist_identity_reviews r ON r.request_id=l.review_id WHERE l.source_id=$1 AND r.reviewer NOT LIKE 'automatic:%')) input`,[source])).rows[0]!;
  return {artists:row.artists,fingerprint:createHash('sha256').update(JSON.stringify([row.input,scope??null,'group-continuity-v2-name-reviews'])).digest('hex')};
 }
 /** A broken normalization edge is a review of an existing union, never a
  * request to merge or an automatic split. Manual aliases in the base group
  * need not resemble each other; only the automatically added edge is checked. */
 private async refreshNameReviews(source:string,scope?:readonly string[]){
  type Current=Member&{name:string;active:boolean};
  const current=(await this.db.query<Current>(`SELECT m.*,a.name,a.missing_since IS NULL active
   FROM canonical_artist_members m JOIN catalog_artists a USING(source_id,remote_artist_id)
   WHERE m.source_id=$1 ORDER BY m.remote_artist_id COLLATE "C"`,[source])).rows;
  const byId=new Map(current.map(m=>[m.remote_artist_id,m]));
  const audits=(await this.db.query<{id:string;canonical_id:string;normalized_key:string;members_before:Member[];members_after:Member[]}>(
   `SELECT id,canonical_id,normalized_key,members_before,members_after FROM artist_union_audit
    WHERE source_id=$1 AND policy=$2 AND reversed_at IS NULL ORDER BY created_at,id`,[source,policy])).rows;
  const reviews=new Map<string,{left:string;right:string;evidence:object}>();
  for(const audit of audits){
   const group=current.filter(m=>m.canonical_artist_id===audit.canonical_id);
   if(!group.some(m=>m.active)||scope&&group.some(m=>!scope.includes(m.remote_artist_id)))continue;
   const before=new Set(audit.members_before.map(m=>m.remote_artist_id));
   const members=audit.members_after.flatMap(m=>{const c=byId.get(m.remote_artist_id);return c?.canonical_artist_id===audit.canonical_id?[c]:[];});
   const added=members.filter(m=>!before.has(m.remote_artist_id)&&m.linked_by==='normalized-name');
   const base=members.filter(m=>before.has(m.remote_artist_id));
   for(const member of added){
    const anchors=before.size?base:members.filter(m=>artistUnionKey(m.name)!==artistUnionKey(member.name));
    if(!anchors.length||before.size&&anchors.some(m=>artistUnionKey(m.name)===artistUnionKey(member.name)))continue;
    const [left,right]=pair(member.remote_artist_id,anchors[0]!.remote_artist_id);
    reviews.set(left+'\0'+right,{left:left!,right:right!,evidence:{action:'review-existing-union',
     canonicalId:audit.canonical_id,auditId:audit.id,normalizedKey:audit.normalized_key,
     members:group.map(m=>({id:m.remote_artist_id,name:m.name,active:m.active,linkedBy:m.linked_by}))}});
   }
  }
  for(const {left,right,evidence} of reviews.values())await this.db.query(`INSERT INTO artist_union_proposals(source_id,left_id,right_id,reason,evidence)
   VALUES($1,$2,$3,'normalized_name_changed',$4) ON CONFLICT(source_id,left_id,right_id,reason)
   DO UPDATE SET evidence=EXCLUDED.evidence,active=true,updated_at=clock_timestamp()
   WHERE artist_union_proposals.evidence IS DISTINCT FROM EXCLUDED.evidence OR NOT artist_union_proposals.active`,[source,left,right,JSON.stringify(evidence)]);
  await this.db.query(`UPDATE artist_union_proposals p SET active=false WHERE source_id=$1 AND active AND reason='normalized_name_changed'
   AND ($2::text[] IS NULL OR left_id=ANY($2::text[]) AND right_id=ANY($2::text[]))
   AND NOT EXISTS(SELECT 1 FROM jsonb_to_recordset($3::jsonb) AS keep(l text,r text) WHERE keep.l=p.left_id AND keep.r=p.right_id)`,
   [source,scope??null,JSON.stringify([...reviews.values()].map(r=>({l:r.left,r:r.right})))]);
 }
 async nameReviews(source:string,ids?:readonly string[]){
  return (await this.db.query(`SELECT p.left_id,p.right_id,a.name left_name,b.name right_name,p.reason,p.evidence
   FROM artist_union_proposals p JOIN catalog_artists a ON a.source_id=p.source_id AND a.remote_artist_id=p.left_id
   JOIN catalog_artists b ON b.source_id=p.source_id AND b.remote_artist_id=p.right_id
   JOIN canonical_artist_members l ON l.source_id=p.source_id AND l.remote_artist_id=p.left_id
   JOIN canonical_artist_members r ON r.source_id=p.source_id AND r.remote_artist_id=p.right_id AND r.canonical_artist_id=l.canonical_artist_id
   WHERE p.source_id=$1 AND p.active AND p.reason='normalized_name_changed'
   AND ($2::text[] IS NULL OR p.left_id=ANY($2::text[]) OR p.right_id=ANY($2::text[]))
   ORDER BY p.left_id,p.right_id`,[source,ids??null])).rows;
 }
 private async propagatePauses(source:string,ids:readonly string[]){
  await this.db.query(`INSERT INTO metadata_artist_pauses(source_id,remote_artist_id,provider,reviewer)
   SELECT $1::uuid,id,p.provider,min(p.reviewer) FROM metadata_artist_pauses p CROSS JOIN unnest($2::text[]) id
   WHERE p.source_id=$1 AND p.remote_artist_id=ANY($2::text[]) AND p.active GROUP BY id,p.provider
   ON CONFLICT(source_id,remote_artist_id,provider) DO UPDATE SET active=true,updated_at=clock_timestamp()`,[source,ids]);
 }
 async setPaused(source:string,artist:string,provider:string,paused:boolean,reviewer:string){
  if(!reviewer.trim()||!provider.trim())throw Error('Reviewer and provider required');
  return catalogTransaction(this.db,source,null,async tx=>{
   const ids=(await tx.query<{member_ids:string[]}>('SELECT member_ids FROM hirmos_artist_navigation WHERE source_id=$1 AND remote_artist_id=$2',[source,artist])).rows[0]?.member_ids;
   if(!ids)throw Error('Artist not found');
   await tx.query(`INSERT INTO metadata_artist_pauses(source_id,remote_artist_id,provider,reviewer,active)
    SELECT $1,id,$3,$4,$5 FROM unnest($2::text[]) id ON CONFLICT(source_id,remote_artist_id,provider)
    DO UPDATE SET active=EXCLUDED.active,reviewer=EXCLUDED.reviewer,updated_at=clock_timestamp()`,[source,ids,provider,reviewer,paused]);
   await tx.query(`UPDATE background_jobs SET status=CASE WHEN $4 THEN 'failed' ELSE 'pending' END,
    available_at=CASE WHEN $4 THEN 'infinity'::timestamptz ELSE clock_timestamp() END,
    last_error_code=CASE WHEN $4 THEN 'operator_paused' ELSE NULL END,lease_owner=NULL,lease_expires_at=NULL,
    metadata_failures=0,updated_at=clock_timestamp() WHERE kind='metadata_enrichment' AND payload->>'sourceId'=$1
    AND payload->>'remoteId'=ANY($2::text[]) AND payload->>'provider'=$3
    AND ($4 OR last_error_code='operator_paused')`,[source,ids,provider,paused]);
   await tx.query(`INSERT INTO artist_group_actions(source_id,action,reviewer,members,payload) VALUES($1,$2,$3,$4,$5)`,
    [source,paused?'pause':'resume',reviewer,ids,JSON.stringify({provider})]);
   return {paused,members:ids};
  },true);
 }
 async reject(source:string,a:string,b:string,reviewer:string){
  if(!reviewer.trim()||a===b)throw Error('Two artists and a reviewer required');
  return catalogTransaction(this.db,source,null,async tx=>{
   const rows=(await tx.query<{remote_artist_id:string;member_ids:string[]}>('SELECT remote_artist_id,member_ids FROM hirmos_artist_navigation WHERE source_id=$1 AND remote_artist_id=ANY($2::text[])',[source,[a,b]])).rows;
   if(rows.length!==2)throw Error('Artists not found');
   const left=rows.find(r=>r.remote_artist_id===a)!.member_ids,right=rows.find(r=>r.remote_artist_id===b)!.member_ids;
   if(left.some(id=>right.includes(id)))throw Error('Undo the existing union before rejecting it');
   for(const x of left)for(const y of right){const [l,r]=pair(x,y);
    await tx.query(`INSERT INTO artist_union_separations(source_id,left_id,right_id,reviewer,reason) VALUES($1,$2,$3,$4,'rejected') ON CONFLICT DO NOTHING`,[source,l,r,reviewer]);}
   await tx.query(`UPDATE artist_union_proposals SET active=false WHERE source_id=$1 AND hirmos_artist_union_denied(source_id,left_id,right_id)`,[source]);
   await tx.query(`INSERT INTO artist_group_actions(source_id,action,reviewer,members) VALUES($1,'reject-union',$2,$3)`,[source,reviewer,[...left,...right]]);
   return {status:'rejected'};
  },true);
 }
 async linkManual(source:string,ids:readonly string[],name:string,preferred:string|null,reviewer:string){
  if(ids.length<2||new Set(ids).size!==ids.length||!name.trim()||!reviewer.trim()||preferred&&!ids.includes(preferred))throw Error('Invalid manual union');
  return catalogTransaction(this.db,source,null,async tx=>{
   const service=new ArtistUnions(transactionDatabase(tx));
   const rows=(await tx.query<Artist>(`SELECT a.remote_artist_id,a.name,m.canonical_artist_id FROM catalog_artists a
    LEFT JOIN canonical_artist_members m USING(source_id,remote_artist_id) WHERE a.source_id=$1 AND a.remote_artist_id=ANY($2::text[]) AND a.missing_since IS NULL`,[source,ids])).rows;
   if(rows.length!==ids.length)throw Error('All artists must be active in this source');
   const groups=[...new Set(rows.flatMap(a=>a.canonical_artist_id?[a.canonical_artist_id]:[]))];
   if(groups.length>1)throw Error('Artists already belong to different identities; refusing an implicit merge');
   const canonical=groups[0]??(await tx.query<{id:string}>('INSERT INTO canonical_artists(display_name) VALUES($1) RETURNING id',[name])).rows[0]!.id;
   const before=await service.members(source,canonical);
   const previousName=(await tx.query<{display_name:string}>('SELECT display_name FROM canonical_artists WHERE id=$1',[canonical])).rows[0]!.display_name;
   await tx.query('UPDATE canonical_artists SET display_name=$2 WHERE id=$1 AND display_name IS DISTINCT FROM $2',[canonical,name]);
   await tx.query(`INSERT INTO canonical_artist_members(canonical_artist_id,source_id,remote_artist_id,linked_by)
    SELECT $1,$2,id,'manual' FROM unnest($3::text[]) id ON CONFLICT(source_id,remote_artist_id) DO UPDATE SET linked_by='manual'`,[canonical,source,ids]);
   if(preferred){
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=false WHERE source_id=$1 AND canonical_artist_id=$2 AND preferred_for_navigation',[source,canonical]);
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=true WHERE source_id=$1 AND remote_artist_id=$2',[source,preferred]);
   }
   const after=await service.members(source,canonical);
   await service.propagatePauses(source,after.map(m=>m.remote_artist_id));
   const audit=(await tx.query<{id:string}>(`INSERT INTO artist_union_audit(source_id,canonical_id,normalized_key,policy,members_before,members_after,reviewer,display_name_before,display_name_after)
    VALUES($1,$2,$3,'manual-group-v1',$4,$5,$6,$7,$8) RETURNING id`,[source,canonical,artistUnionKey(name),JSON.stringify(before),JSON.stringify(after),reviewer,previousName,name])).rows[0]!.id;
   return {status:'linked',canonicalArtistId:canonical,members:after.length,auditId:audit};
  },true);
 }
 private async members(sourceId:string,canonical:string):Promise<Member[]>{
  return (await this.db.query<Member>(`SELECT remote_artist_id,canonical_artist_id,linked_by,preferred_for_navigation
   FROM canonical_artist_members WHERE source_id=$1 AND canonical_artist_id=$2 ORDER BY remote_artist_id COLLATE "C"`,[sourceId,canonical])).rows;
 }
 private async suspendAutomatic(sourceId:string,ids:readonly string[]){
  const links=(await this.db.query<{remote_artist_id:string;namespace:string}>(`SELECT l.* FROM metadata_artist_identity_links l
   JOIN metadata_artist_identity_reviews r ON r.request_id=l.review_id WHERE l.source_id=$1 AND l.remote_artist_id=ANY($2::text[])
   AND l.state<>'revoked' AND r.reviewer LIKE 'automatic:%'
   AND NOT EXISTS(SELECT 1 FROM metadata_artist_identity_suspensions s WHERE s.id=l.suspension_id AND s.reason='automatic-reference-changed')`,[sourceId,ids])).rows;
  for(const id of [...new Set(links.map(l=>l.remote_artist_id))]){
   const selected=links.filter(l=>l.remote_artist_id===id),suspension=randomUUID();
   await this.db.query(`INSERT INTO metadata_artist_identity_suspensions
    (id,source_id,remote_artist_id,reason,policy,previous_links,proposed_references,evidence)
    VALUES($1,$2,$3,'normalized-union',$4,$5,'[]'::jsonb,$6)`,[suspension,sourceId,id,policy,JSON.stringify(selected),JSON.stringify({members:ids})]);
   await this.db.query(`UPDATE metadata_artist_identity_links SET state='needs_review',suspension_id=$3,
     revision=revision+1,updated_at=clock_timestamp() WHERE source_id=$1 AND remote_artist_id=$2 AND namespace=ANY($4::text[])`,[sourceId,id,suspension,selected.map(l=>l.namespace)]);
  }
 }
 async propose(sourceId:string,a:string,b:string,reason:string,evidence:object){
  if(a===b)return;
  const [left,right]=pair(a,b);
  await this.db.query(`INSERT INTO artist_union_proposals(source_id,left_id,right_id,reason,evidence) SELECT $1,$2,$3,$4,$5 WHERE NOT hirmos_artist_union_denied($1,$2,$3)
    AND NOT EXISTS(SELECT 1 FROM canonical_artist_members a JOIN canonical_artist_members b USING(source_id,canonical_artist_id)
      WHERE a.source_id=$1 AND a.remote_artist_id=$2 AND b.remote_artist_id=$3)
    ON CONFLICT(source_id,left_id,right_id,reason) DO UPDATE SET evidence=EXCLUDED.evidence,active=true,updated_at=clock_timestamp()
    WHERE artist_union_proposals.evidence IS DISTINCT FROM EXCLUDED.evidence OR NOT artist_union_proposals.active`,[sourceId,left,right,reason,JSON.stringify(evidence)]);
 }
 private async proposeGroup(source:string,ids:string[],reason:string,evidence:object){
  for(let i=0;i<ids.length;i++)for(const b of ids.slice(i+1))await this.propose(source,ids[i]!,b,reason,evidence);
 }
 async proposals(sourceId:string,ids?:readonly string[]){
  return (await this.db.query(`SELECT p.left_id,p.right_id,a.name left_name,b.name right_name,p.reason,p.evidence
    FROM artist_union_proposals p JOIN catalog_artists a ON a.source_id=p.source_id AND a.remote_artist_id=p.left_id
    JOIN catalog_artists b ON b.source_id=p.source_id AND b.remote_artist_id=p.right_id WHERE p.source_id=$1 AND p.active AND p.reason<>'normalized_name_changed' AND NOT hirmos_artist_union_denied(p.source_id,p.left_id,p.right_id)
    AND ($2::text[] IS NULL OR p.left_id=ANY($2::text[]) OR p.right_id=ANY($2::text[])) ORDER BY p.left_id,p.right_id,p.reason`,[sourceId,ids??null])).rows;
 }
 async undo(sourceId:string,auditId:string,reviewer:string){
  if(!reviewer.trim()||reviewer.length>200)throw Error('A reviewer is required');
  return catalogTransaction(this.db,sourceId,null,async tx=>{
   const service=new ArtistUnions(transactionDatabase(tx));
   const audit=(await tx.query<{policy:string;display_name_before:string|null;display_name_after:string|null;canonical_id:string;members_before:Member[];members_after:Member[];reversed_at:Date|null}>(
    'SELECT * FROM artist_union_audit WHERE id=$1 AND source_id=$2 FOR UPDATE',[auditId,sourceId])).rows[0];
   if(!audit)throw Error('Artist union audit not found');if(audit.reversed_at)return {status:'already_reversed'};
   const current=await service.members(sourceId,audit.canonical_id);
   if(audit.display_name_after!==null&&(await tx.query<{display_name:string}>('SELECT display_name FROM canonical_artists WHERE id=$1',[audit.canonical_id])).rows[0]?.display_name!==audit.display_name_after)throw Error('Union changed since this audit; review the current name first');
   if(membership(current)!==membership(audit.members_after))throw Error('Union changed since this audit; review the current membership first');
   const beforeIds=new Set(audit.members_before.map(m=>m.remote_artist_id)),ids=current.map(m=>m.remote_artist_id);
   for(let i=0;i<ids.length;i++)for(const b of ids.slice(i+1))if(!beforeIds.has(ids[i]!)||!beforeIds.has(b)){
    const [left,right]=pair(ids[i]!,b);
    await tx.query(`INSERT INTO artist_union_separations(source_id,left_id,right_id,reviewer) VALUES($1,$2,$3,$4)
     ON CONFLICT DO NOTHING`,[sourceId,left,right,reviewer]);
   }
   await service.propagatePauses(sourceId,ids);
   await service.suspendAutomatic(sourceId,ids);
   await tx.query("SELECT set_config('hirmos.union_change',$1,true)",[audit.policy.startsWith('normalized-')?'automatic':'manual']);
   await tx.query('DELETE FROM canonical_artist_members WHERE source_id=$1 AND canonical_artist_id=$2',[sourceId,audit.canonical_id]);
   for(const m of audit.members_before)await tx.query(`INSERT INTO canonical_artist_members
    (source_id,canonical_artist_id,remote_artist_id,linked_by,preferred_for_navigation) VALUES($1,$2,$3,$4,$5)`,
    [sourceId,m.canonical_artist_id,m.remote_artist_id,m.linked_by,m.preferred_for_navigation]);
   await tx.query("SELECT set_config('hirmos.union_change','',true)");
   if(audit.display_name_before!==null)await tx.query('UPDATE canonical_artists SET display_name=$2 WHERE id=$1 AND display_name IS DISTINCT FROM $2',[audit.canonical_id,audit.display_name_before]);
   await tx.query('UPDATE artist_union_audit SET reversed_at=clock_timestamp(),reviewer=$2 WHERE id=$1',[auditId,reviewer]);
   return {status:'reversed'};
  },true);
 }
}

export function unionSuggestion(a:string,b:string):string|null{
 const left=normalizeIdentityText(a),right=normalizeIdentityText(b);
 if(!left||!right)return null;
 if(left===right)return 'normalized_search_name';
 const l=left.replace(/^the /,''),r=right.replace(/^the /,'');
 if(l===r)return 'article';
 // A single insertion/deletion/substitution is only a review hint. No fuzzy
 // identity decision, translation, or canonical mutation follows this hint.
 if(Math.min(l.length,r.length)<5||Math.abs(l.length-r.length)>1)return null;
 let i=0,j=0,edits=0;
 while(i<l.length&&j<r.length){if(l[i]===r[j]){i++;j++;continue;}
  if(++edits>1)return null;if(l.length>=r.length)i++;if(r.length>=l.length)j++;}
 return edits+l.length-i+r.length-j===1?'spelling_hint':null;
}

/** Indexed hint candidates, computed before the exclusive catalog gate. */
function suggestPairs(artists:Artist[],scope?:readonly string[]):[Artist,Artist,string][]{
 const buckets=new Map<string,Artist[]>(),pairs=new Map<string,[Artist,Artist,string]>();
 for(const a of artists){if(identityPlaceholder(a.name)||scope&&!scope.includes(a.remote_artist_id))continue;
  const key=normalizeIdentityText(a.name).replace(/^the /,'');if(!key)continue;
  const signatures=new Set([key]);if(key.length>=5)for(let i=0;i<key.length;i++)signatures.add(key.slice(0,i)+key.slice(i+1));
  for(const sig of signatures){for(const b of buckets.get(sig)??[]){const reason=unionSuggestion(a.name,b.name);
    if(reason)pairs.set(JSON.stringify(pair(a.remote_artist_id,b.remote_artist_id)),[a,b,reason]);}
   buckets.set(sig,[...(buckets.get(sig)??[]),a]);}
 }
 return [...pairs.values()];
}
