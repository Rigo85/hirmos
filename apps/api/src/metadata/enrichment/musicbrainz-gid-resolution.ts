import {snapshotKey,type MusicBrainzSqlSession} from './musicbrainz-sql-session.js';

// Identifiers are never derived from names. The redirect table points at a
// numeric row in the same entity table, not at another historical UUID.
const tables={artist:'artist',recording:'recording',release:'release',release_group:'release_group',work:'work'} as const;
type Entity=keyof typeof tables;
type Outcome='current'|'redirected'|'missing'|'conflict';
export interface GidResolution {
 entity:Entity; original:string; current:string|null; rowId:number|null; outcome:Outcome; generation:string;
}
export async function resolveMusicBrainzGids(s:MusicBrainzSqlSession,entity:Entity,ids:readonly string[]){
 const table=tables[entity],generation=snapshotKey(s.snapshot),results=new Map<string,GidResolution>();
 const unique=[...new Set(ids.map(id=>id.toLowerCase()))];
 for(let i=0;i<unique.length;i+=256){
  const rows=await s.query<{original:string;direct:number|null;redirect:number|null;target:string|null;target_redirect:boolean}>(`SELECT q.gid::text original,d.id direct,r.new_id redirect,t.gid::text target,
    EXISTS(SELECT 1 FROM musicbrainz.${table}_gid_redirect n WHERE n.gid=t.gid) target_redirect
    FROM unnest($1::uuid[]) q(gid)
    LEFT JOIN musicbrainz.${table} d ON d.gid=q.gid
    LEFT JOIN musicbrainz.${table}_gid_redirect r ON r.gid=q.gid
    LEFT JOIN musicbrainz.${table} t ON t.id=r.new_id`,[unique.slice(i,i+256)]);
  for(const row of rows){
   const {original,direct,redirect,target}=row;
   const outcome:Outcome=redirect===null?(direct===null?'missing':'current'):
    direct!==null||target===null||row.target_redirect?'conflict':'redirected';
   results.set(original,{entity,original,outcome,generation,current:outcome==='current'?original:outcome==='redirected'?target:null,
    rowId:outcome==='current'?direct:outcome==='redirected'?redirect:null});
  }
 }
 return results;
}
