export interface RecordingWorkState {
 sourceEnabled:boolean;paused:boolean;identityPending:boolean;identityAvailable:boolean;identityBlocked?:boolean;
 identityConfigured:boolean;fresh:boolean;scanExists:boolean;error:string|null;attempts:number;localFailures:number;
}
/** Terminal holds never masquerade as running work. This does not enqueue or
 * reset anything; delivery may wait only within its existing optional budget. */
export function recordingWorkOutcome(s:RecordingWorkState):{outcome:string;temporary:boolean}|null {
 const held=(outcome:string,temporary=false)=>({outcome,temporary});
 if(!s.sourceEnabled)return held('source_disabled');
 if(s.identityAvailable&&s.fresh)return null;
 if(s.identityBlocked)return held('identity_dependency_blocked');
 if(s.identityPending&&!s.paused)return held('identity_pending',true);
 if(!s.identityAvailable)return held(s.paused?'metadata_paused':'identity_unavailable');
 if(s.paused)return held('metadata_paused');
 if(s.error==='not-ready')return held('recording_configuration_required');
 if(s.error==='invalid-data'||s.error==='limit')return held('recording_scan_invalid');
 if(s.error==='identity-review')return held('identity_review_required');
 if(s.attempts>=6||s.localFailures>=20)return held('recording_scan_exhausted');
 // A recovered identity is sufficient to reopen identity_unavailable at sweep.
 if(s.scanExists||s.identityConfigured)return held('recording_scan_pending',true);
 return held('recording_unavailable');
}
