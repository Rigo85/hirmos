/** Infrastructure/coordination failures are not unsuccessful provider requests. */
export class LocalWorkError extends Error {
  constructor(public readonly reason:string,public readonly retryAt:number|null=null,
    public readonly sqlState:string|null=null){super(reason);}
}
export function databaseFailure(error:unknown):{reason:string;sqlState:string}|null {
  if(!error||typeof error!=='object'||!('code' in error)||typeof error.code!=='string')return null;
  const code=error.code;
  if(code==='55P03'||code==='40P01'||code==='40001')return {reason:'database_contention',sqlState:code};
  if(code==='57014')return {reason:'database_cancelled',sqlState:code};
  if(/^08[0-9A-Z]{3}$/.test(code)||['57P01','57P02','57P03','53300','ECONNREFUSED','ECONNRESET','ETIMEDOUT'].includes(code))
    return {reason:'database_unavailable',sqlState:code};
  if(/^[0-9A-Z]{5}$/.test(code))return {reason:'database_error',sqlState:code};
  return null;
}
