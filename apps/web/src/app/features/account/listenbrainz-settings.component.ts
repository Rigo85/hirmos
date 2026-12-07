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
        @if(state.suspended){<p role="alert">ListenBrainz rechazó la autorización. Desvincula y vuelve a conectar con un token válido.</p>}
        <p>{{state.sent}} enviadas · {{state.pending}} pendientes · {{state.held}} retenidas</p>
        @if(state.held){<p>Hay escuchas que no pudieron enviarse. Se conservan para revisión y no se reintentan indefinidamente.</p>}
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
