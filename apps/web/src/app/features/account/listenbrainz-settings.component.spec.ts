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
it('renews the same account without disconnecting and immediately clears the secret',async()=>{
 const{fixture,http}=await setup({...blank,connected:true,username:'example',suspended:true,held:1});
 expect(fixture.nativeElement.textContent).toContain('las escuchas nuevas siguen guardándose');
 const input=fixture.nativeElement.querySelector('#lb-renew-token') as HTMLInputElement;
 input.value='synthetic-renew-token';input.dispatchEvent(new Event('input'));fixture.detectChanges();
 fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit'));fixture.detectChanges();expect(input.value).toBe('');
 const req=http.expectOne('/api/account/listenbrainz/credential');expect(req.request.body.token).toBe('synthetic-renew-token');expect(req.request.body.requestId).toMatch(/^[a-f0-9-]{36}$/);
 req.flush({...blank,connected:true,username:'example',held:1});await fixture.whenStable();fixture.detectChanges();
 expect(fixture.nativeElement.textContent).toContain('Token renovado');http.expectNone(r=>r.method==='DELETE');
});
it('reuses the recovery request ID after an unconfirmed response and never requests accepted listens',async()=>{
 const{fixture,http}=await setup({...blank,connected:true,username:'example',held:2,sent:8});
 const button=()=>[...fixture.nativeElement.querySelectorAll('button')].find((b:any)=>b.textContent.includes('Reintentar escuchas')) as HTMLButtonElement;
 button().click();const first=http.expectOne('/api/account/listenbrainz/retry'),id=first.request.body.requestId;
 expect(Object.keys(first.request.body)).toEqual(['requestId']);first.flush({}, {status:503,statusText:'Unavailable'});await fixture.whenStable();fixture.detectChanges();
 button().click();const second=http.expectOne('/api/account/listenbrainz/retry');expect(second.request.body.requestId).toBe(id);
 second.flush({recovered:2,status:{...blank,connected:true,username:'example',pending:2,sent:8}});await fixture.whenStable();fixture.detectChanges();
 expect(fixture.nativeElement.textContent).toContain('8 aceptadas por ListenBrainz');expect(fixture.nativeElement.textContent).toContain('2 escuchas preparadas');
});
it('disables recovery while authorization is suspended and explains delayed visibility',async()=>{
 const{fixture}=await setup({...blank,connected:true,username:'example',held:1,suspended:true,uncertain:1});
 const button=[...fixture.nativeElement.querySelectorAll('button')].find((b:any)=>b.textContent.includes('Reintentar escuchas')) as HTMLButtonElement;
 expect(button.disabled).toBe(true);expect(fixture.nativeElement.textContent).toContain('ListenBrainz puede tardar');expect(fixture.nativeElement.textContent).toContain('respuesta no confirmada');
});
