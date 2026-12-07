import {provideHttpClient} from '@angular/common/http';
import {HttpTestingController,provideHttpClientTesting} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {afterEach,beforeEach,expect,it} from 'vitest';
import type {ListenBrainzStatus} from '@hirmos/contracts';
import {ListenBrainzSettingsComponent} from './listenbrainz-settings.component';
beforeEach(()=>TestBed.configureTestingModule({imports:[ListenBrainzSettingsComponent],providers:[provideHttpClient(),provideHttpClientTesting()]}));
afterEach(()=>TestBed.inject(HttpTestingController).verify());
const blank:ListenBrainzStatus={connected:false,username:null,enabledAt:null,suspended:false,pending:0,sent:0,held:0,lastError:null};
async function setup(status=blank){const fixture=TestBed.createComponent(ListenBrainzSettingsComponent);fixture.detectChanges();const http=TestBed.inject(HttpTestingController);http.expectOne('/api/account/listenbrainz').flush(status);await fixture.whenStable();fixture.detectChanges();return{fixture,http};}
it('requires explicit consent and clears the token input immediately on submit',async()=>{
 const{fixture,http}=await setup();const token=fixture.nativeElement.querySelector('#lb-token') as HTMLInputElement;
 token.value='synthetic-user-token';token.dispatchEvent(new Event('input'));fixture.detectChanges();
 const form=fixture.nativeElement.querySelector('form');form.dispatchEvent(new Event('submit'));http.expectNone(r=>r.method==='POST');
 const consent=fixture.nativeElement.querySelector('[type=checkbox]') as HTMLInputElement;consent.click();fixture.detectChanges();form.dispatchEvent(new Event('submit'));fixture.detectChanges();
 expect(token.value).toBe('');const req=http.expectOne(r=>r.method==='POST');expect(req.request.body).toEqual({token:'synthetic-user-token',consent:true});
 req.flush({...blank,connected:true,username:'example',enabledAt:new Date().toISOString()});await fixture.whenStable();fixture.detectChanges();
 expect(fixture.nativeElement.textContent).toContain('example');expect(fixture.nativeElement.textContent).not.toContain('synthetic-user-token');
});
it('disconnects without changing playback and reloads status',async()=>{
 const{fixture,http}=await setup({...blank,connected:true,username:'example',enabledAt:new Date().toISOString()});
 const button=[...fixture.nativeElement.querySelectorAll('button')].find((b:any)=>b.textContent.includes('Desvincular')) as HTMLButtonElement;button.click();
 http.expectOne(r=>r.method==='DELETE').flush(null);await Promise.resolve();await Promise.resolve();http.expectOne(r=>r.method==='GET').flush(blank);await fixture.whenStable();fixture.detectChanges();expect(fixture.nativeElement.textContent).toContain('Desvinculado');
});
it('reports an invalid token without retaining or displaying it',async()=>{
 const{fixture,http}=await setup();const input=fixture.nativeElement.querySelector('#lb-token') as HTMLInputElement;input.value='synthetic-user-token';input.dispatchEvent(new Event('input'));
 fixture.nativeElement.querySelector('[type=checkbox]').click();fixture.detectChanges();fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit'));
 http.expectOne(r=>r.method==='POST').flush({code:'INVALID_TOKEN'},{status:400,statusText:'Bad Request'});await fixture.whenStable();fixture.detectChanges();expect(fixture.nativeElement.textContent).toContain('El token no es válido');expect(input.value).toBe('');
});
