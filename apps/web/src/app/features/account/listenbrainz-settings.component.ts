import {DatePipe} from '@angular/common';
import {HttpClient,HttpErrorResponse} from '@angular/common/http';
import {Component,inject,signal} from '@angular/core';
import {FormControl,FormGroup,ReactiveFormsModule,Validators} from '@angular/forms';
import {firstValueFrom,timeout} from 'rxjs';
import type {ListenBrainzStatus} from '@hirmos/contracts';

@Component({
  selector:'app-listenbrainz-settings',imports:[ReactiveFormsModule,DatePipe],
  template:`<section class="account-ui" aria-labelledby="listenbrainz-title">
    <h2 id="listenbrainz-title">Escuchas en ListenBrainz</h2>
    <p>Vincula tu cuenta para guardar allí las canciones que escuchas en Hirmos. Es opcional y solo afecta a tu usuario.</p>
    @if(error()){<p class="form-error" role="alert">{{error()}}</p>}
    @if(notice()){<p class="success-message" role="status">{{notice()}}</p>}
    @if(loading()){<p role="status">Consultando conexión…</p>}
    @if(status();as state){
      @if(state.connected){
        <p><strong>{{state.username}}</strong> · Desde {{state.enabledAt|date:'dd/MM/yyyy HH:mm'}}</p>
        @if(state.suspended){<p role="alert">ListenBrainz rechazó la autorización. Renueva el token: las escuchas nuevas siguen guardándose y la cola se conserva.</p>}
        <p>{{state.sent}} aceptadas por ListenBrainz · {{state.pending}} pendientes · {{state.held}} retenidas</p>
        @if(state.held){<p>Hay escuchas que no pudieron enviarse. Se conservan para revisión y no se reintentan indefinidamente.</p>}
        <p>ListenBrainz puede tardar en mostrar las escuchas que ya aceptó.</p>
        @if(state.oldestPendingAt){<p>Pendiente más antigua: {{state.oldestPendingAt|date:'dd/MM/yyyy HH:mm'}}</p>}
        @if(state.uncertain){<p>{{state.uncertain}} con respuesta no confirmada. Su recuperación conserva el envío original.</p>}
        @if(state.lastError){<p>Último estado: {{failureText(state.lastError)}}</p>}
        <form [formGroup]="renewForm" (ngSubmit)="renew()">
          <div class="form-field"><label for="lb-renew-token">Renovar token de {{state.username}}</label>
            <input id="lb-renew-token" type="password" autocomplete="off" spellcheck="false" maxlength="256" formControlName="token" /></div>
          <button class="outline-button" [disabled]="busy()||renewForm.invalid">Renovar sin cancelar la cola</button>
        </form>
        @if(state.held){<button class="outline-button" [disabled]="busy()||state.suspended" (click)="retryHeld()">Reintentar escuchas retenidas</button>}
        <p>Desvincular cancela los envíos pendientes. No borra lo que ya recibió ListenBrainz; un envío en curso puede terminar.</p>
        <div class="actions"><button class="outline-button" [disabled]="busy()||loading()" (click)="disconnect()">Desvincular y detener envíos</button>
        <button class="outline-button" [disabled]="busy()||loading()" (click)="load()">Actualizar estado</button></div>
      }@else{
        <p>Necesitas tu propia cuenta de ListenBrainz. Copia el <a href="https://listenbrainz.org/settings/" target="_blank" rel="noopener noreferrer">User Token de sus ajustes</a>; no tu contraseña.</p>
        <form [formGroup]="form" (ngSubmit)="connect()">
          <fieldset [disabled]="busy()" class="form-fields">
            <div class="form-field"><label for="lb-token">User Token</label>
              <input id="lb-token" type="password" autocomplete="off" spellcheck="false" maxlength="256" formControlName="token" /></div>
            <label class="consent"><input type="checkbox" formControlName="consent" />
              <span>Enviar mis escuchas nuevas desde que lo active, incluidas las offline cuando vuelva al modo online.</span></label>
            <p>No se enviará mi historial anterior. ListenBrainz recibirá artista, canción, álbum, duración y fecha de escucha; su visibilidad depende de ese servicio.</p>
            <button class="primary-button primary-button--compact" [disabled]="busy()||form.invalid">{{busy()?'Validando…':'Vincular y activar'}}</button>
          </fieldset>
        </form>
      }
    }@else if(!loading()) {<button class="outline-button" (click)="load()" [disabled]="busy()">Volver a consultar</button>}
  </section>`,
  styles:[`:host{display:block}section{padding:1.5rem;border:1px solid var(--border-color,#303238);border-radius:1rem;margin-top:1.5rem}p{line-height:1.6;color:var(--text-secondary,#a4a9b4)}h2{margin-top:0}fieldset{border:0;padding:0;min-width:0}.consent{display:flex;gap:.75rem;align-items:flex-start;margin:1rem 0}.consent input{width:1.2rem;height:1.2rem;flex-shrink:0}.actions{display:flex;flex-wrap:wrap;gap:.75rem}a{color:var(--accent,#f2b857)}.form-field input{max-width:100%;box-sizing:border-box}`],
})
export class ListenBrainzSettingsComponent {
  private readonly http=inject(HttpClient);
  protected readonly status=signal<ListenBrainzStatus|null>(null);
  protected readonly loading=signal(false);protected readonly busy=signal(false);
  protected readonly error=signal('');protected readonly notice=signal('');
  protected readonly form=new FormGroup({token:new FormControl('',{nonNullable:true,validators:[Validators.required,Validators.minLength(16),Validators.maxLength(256)]}),consent:new FormControl(false,{nonNullable:true,validators:[Validators.requiredTrue]})});
  protected readonly renewForm=new FormGroup({token:new FormControl('',{nonNullable:true,validators:[Validators.required,Validators.minLength(16),Validators.maxLength(256)]})});
  private retryRequestId:string|null=null;
  protected failureText(code:string):string{
    if(code.startsWith('database_')||code==='gate_wait')return 'Esperando recuperación de la base de datos';
    if(code==='gate_cooldown')return 'Esperando el turno de envío';
    if(code==='gate_recovery_required')return 'El administrador debe revisar un envío interrumpido del servicio';
    if(code==='metadata_wait')return 'Esperando la identificación de la canción';
    if(code==='authorization')return 'Token rechazado';
    if(code==='delivery_uncertain')return 'Se agotó la recuperación sin confirmar la respuesta';
    if(code==='retry_exhausted')return 'Se agotaron los intentos de envío';
    if(code==='invalid_response')return 'ListenBrainz devolvió una respuesta que no pudimos validar';
    return 'No se confirmó la entrega; la escucha sigue guardada';
  }
  protected async renew():Promise<void>{
    if(this.busy()||this.renewForm.invalid)return;this.busy.set(true);this.error.set('');this.notice.set('');
    const token=this.renewForm.controls.token.value.trim();this.renewForm.reset();
    try{this.status.set(await firstValueFrom(this.http.post<ListenBrainzStatus>('/api/account/listenbrainz/credential',
      {token,requestId:crypto.randomUUID()}).pipe(timeout(15000))));this.notice.set('Token renovado. La cola se conserva; puedes reintentar las retenidas.');}
    catch(error){this.error.set(error instanceof HttpErrorResponse&&error.error?.code==='ACCOUNT_MISMATCH'?
      'El token pertenece a otra cuenta de ListenBrainz. La cola no se ha cambiado.':'No pudimos renovar el token. La cola se conserva.');}
    finally{this.busy.set(false);}
  }
  protected async retryHeld():Promise<void>{
    if(this.busy())return;this.busy.set(true);this.error.set('');this.notice.set('');this.retryRequestId??=crypto.randomUUID();
    try{const result=await firstValueFrom(this.http.post<{recovered:number;status:ListenBrainzStatus}>('/api/account/listenbrainz/retry',
      {requestId:this.retryRequestId}).pipe(timeout(15000)));this.status.set(result.status);this.retryRequestId=null;
      this.notice.set(`${result.recovered} escuchas preparadas para reintentar. Las aceptadas no se vuelven a enviar.`);}
    catch{this.error.set('No pudimos confirmar la recuperación. Puedes repetirla; las escuchas se conservan.');}
    finally{this.busy.set(false);}
  }
  constructor(){void this.load();}
  protected async load():Promise<void>{
    this.loading.set(true);this.error.set('');
    try{this.status.set(await firstValueFrom(this.http.get<ListenBrainzStatus>('/api/account/listenbrainz').pipe(timeout(15000))));}
    catch{this.error.set('No pudimos consultar ListenBrainz. Tu reproducción no depende de esta conexión.');}
    finally{this.loading.set(false);}
  }
  protected async connect():Promise<void>{
    if(this.busy()||this.form.invalid)return;this.busy.set(true);this.error.set('');this.notice.set('');
    const token=this.form.controls.token.value.trim();this.form.controls.token.reset('');
    try{this.status.set(await firstValueFrom(this.http.post<ListenBrainzStatus>('/api/account/listenbrainz',{token,consent:true}).pipe(timeout(15000))));
      this.form.reset();this.notice.set('Vinculado. Se enviarán únicamente tus escuchas nuevas.');}
    catch(error){this.error.set(error instanceof HttpErrorResponse&&error.error?.code==='INVALID_TOKEN'?'El token no es válido. Copia el User Token de ListenBrainz.':'No pudimos confirmar la vinculación. Actualiza el estado antes de volver a intentarlo.');}
    finally{this.busy.set(false);}
  }
  protected async disconnect():Promise<void>{
    if(this.busy())return;this.busy.set(true);this.error.set('');this.notice.set('');
    try{await firstValueFrom(this.http.delete('/api/account/listenbrainz').pipe(timeout(15000)));await this.load();this.notice.set('Desvinculado. No se enviarán nuevas escuchas.');}
    catch{this.error.set('No pudimos confirmar la desvinculación. Actualiza el estado y vuelve a intentarlo.');}
    finally{this.busy.set(false);}
  }
}
