import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {runInNewContext} from 'node:vm';
import {describe,it,expect} from 'vitest';

const template=readFileSync(new URL('../../../deploy/pm2/ecosystem.config.example.cjs',import.meta.url),'utf8');
function evaluate(extra=''){
 const environment=['NODE_ENV=production','HOST=127.0.0.1','PORT=3013',
  'HIRMOS_METADATA_MODE=independent','LISTENBRAINZ_TOKEN_FILE=/private/example/token',
  'MUSICBRAINZ_DATABASE_URL=postgresql://reader@localhost/musicbrainz',extra].filter(Boolean).join('\n');
 const module={exports:{} as {apps?:{env:Record<string,string>}[]}};
 runInNewContext(template,{module,__dirname:'/example/deploy/pm2',
  process:{env:{HIRMOS_ENV_FILE:'/private/example/production.env'},execPath:'/example/node'},
  require:(name:string)=>name==='node:fs'?{readFileSync:()=>environment}:name==='node:path'?{resolve}:(()=>{throw Error('Unexpected module');})()});
 return module.exports.apps![0]!;
}
describe('PM2 deployment configuration',()=>{
 it('passes independent metadata settings to the server without enabling report delivery',()=>{
  const app=evaluate();expect(app.env['HIRMOS_METADATA_MODE']).toBe('independent');
  expect(app.env['LISTENBRAINZ_TOKEN_FILE']).toBe('/private/example/token');
  expect(app.env['MUSICBRAINZ_DATABASE_URL']).toBe('postgresql://reader@localhost/musicbrainz');
  expect(app.env['HIRMOS_METADATA_REPORT_FILE']).toBeUndefined();
 });
 it('keeps the explicit allowlist for unknown configuration keys',()=>{
  expect(()=>evaluate('UNREVIEWED_SETTING=value')).toThrow('Unexpected environment key');
 });
});
