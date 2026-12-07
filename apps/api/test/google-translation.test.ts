import {describe,it,expect,vi} from 'vitest';
import {GoogleTranslationProvider} from '../src/metadata/enrichment/google-translation-provider.js';
const key='x'.repeat(40), ok=()=>Response.json({data:{translations:[{translatedText:'English biography',model:'nmt'}]}});
const options=()=>({deadlineAt:Date.now()+10000,beforeAttempt:vi.fn(async()=>{})});
describe('Google biography translation',()=>{
 it('maps Bokmål to Basic NMT Norwegian without switching models or detecting the language',async()=>{
  const net=vi.fn<typeof fetch>(async()=>ok()),provider=new GoogleTranslationProvider(key,net);
  expect(provider.supportsLanguage('nb')).toBe(true);expect(provider.supportsLanguage('nn')).toBe(false);
  await provider.translate('Norsk tekst','nb','en',options());
  expect(JSON.parse(String(net.mock.calls[0]![1]?.body))).toEqual({q:['Norsk tekst'],source:'no',target:'en',format:'text',model:'nmt'});
 });
 it('uses explicit NMT, text and a private header; reserves each dispatched attempt',async()=>{
  const net=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{}',{status:503})).mockImplementation(async()=>ok());
  const opt=options();expect(await new GoogleTranslationProvider(key,net).translate('Ελληνικά','el','en',opt)).toBe('English biography');
  expect(net).toHaveBeenCalledTimes(2);expect(opt.beforeAttempt).toHaveBeenCalledTimes(2);
  for(const [url,init] of net.mock.calls){expect(String(url)).toBe('https://translation.googleapis.com/language/translate/v2');
   expect(init?.method).toBe('POST');expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(key);
   expect(JSON.parse(String(init?.body))).toEqual({q:['Ελληνικά'],source:'el',target:'en',format:'text',model:'nmt'});}
 });
 it.each([[403,'authorization'],[400,'permanent']])('does not retry HTTP %s',async(status,reason)=>{
  const net=vi.fn<typeof fetch>(async()=>Response.json({error:{message:key}},{status:Number(status)}));
  await expect(new GoogleTranslationProvider(key,net).translate('text','el','en',options())).rejects.toMatchObject({reason});expect(net).toHaveBeenCalledTimes(1);
 });
 it('classifies daily quota separately',async()=>{
  const net=vi.fn<typeof fetch>(async()=>Response.json({error:{errors:[{reason:'dailyLimitExceeded'}]}},{status:403}));
  await expect(new GoogleTranslationProvider(key,net).translate('text','el','en',options())).rejects.toMatchObject({reason:'rate_limited',diagnostic:'translation_daily_quota'});expect(net).toHaveBeenCalledTimes(1);
 });
 it.each(['<html>challenge</html>',JSON.stringify({data:{translations:[{translatedText:'text',model:'llm'}]}})])('rejects invalid payload without retry',async body=>{
  const net=vi.fn<typeof fetch>(async()=>new Response(body));await expect(new GoogleTranslationProvider(key,net).translate('text','el','en',options())).rejects.toMatchObject({reason:'invalid_response'});expect(net).toHaveBeenCalledTimes(1);
 });
 it('does not send when reservation fails or caller cancels',async()=>{
  const net=vi.fn<typeof fetch>(async()=>ok());const p=new GoogleTranslationProvider(key,net);
  await expect(p.translate('text','el','en',{...options(),beforeAttempt:async()=>{throw Error('budget');}})).rejects.toBeDefined();
  await expect(p.translate('text','el','en',{...options(),signal:AbortSignal.abort()})).rejects.toBeDefined();expect(net).not.toHaveBeenCalled();
 });
});
