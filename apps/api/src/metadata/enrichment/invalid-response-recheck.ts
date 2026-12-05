/** One durable deferred recheck per uninterrupted validation-failure episode.
 * Never retry order, identity, authorization, or cancellation failures here. */
export function invalidResponseRecheck(provider:string,capability:string,status:string,diagnostic:string|undefined,used:boolean,now=Date.now(),random=Math.random){
 const eligible=provider==='listenbrainz'&&capability==='popular'&&status==='failed'
   &&(diagnostic==='lb-json'||diagnostic?.startsWith('lb-schema-'));
 return eligible&&!used?now+(15+Math.max(0,Math.min(1,random()))*15)*60000:null;
}
