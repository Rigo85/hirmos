export interface EditionDuration {
  albumContext?: {albumId:string;fingerprint:string};
  release: { namespace: string; kind: 'release'; id: string };
  sha256: string;
  durationMs: number;
  disc: number;
  position: number;
  /** Explicit recording link: remote edition position describes the observation,
   * not the local album. Legacy position-based proofs retain their old checks. */
  correspondence?: 'recording';
  recording?: {namespace:string;kind:'recording';id:string};
  trackId?: string;
}

/** Same conservative tolerance for generic and reviewed edition durations. */
export function compatibleDuration(local: number, observed: number | null | undefined): boolean {
  return Number.isFinite(local) && local > 0 && typeof observed === 'number'
    && Number.isFinite(observed) && observed > 0
    && Math.abs(local - observed) <= Math.min(4000, Math.max(2000, local * .01));
}
