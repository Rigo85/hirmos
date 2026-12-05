import { DecimalPipe } from '@angular/common';
import { Component, DestroyRef, computed, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { Album, Track } from '@hirmos/contracts';
import { PlaybackSyncService } from '../core/playback-sync.service';
import { FavoritesService } from '../core/favorites.service';
import { AppIconComponent } from './app-icon.component';
import { LazyCoverDirective } from './lazy-cover.directive';
import { QueueMenuService } from '../core/queue-menu.service';
import { DownloadBadgeComponent } from './download-badge.component';

@Component({
  selector: 'li[appTrackRow]',
  imports: [RouterLink, DecimalPipe, AppIconComponent, LazyCoverDirective, DownloadBadgeComponent],
  host: {
    class: 'track-row',
    '[class.track-row--current]': 'isCurrent()',
    '[class.track-row--playing]': 'isPlaying()',
    '[class.track-row--recent]': "presentation() === 'recent'",
    '[class.track-row--album]': "presentation() === 'album'",
    '[class.track-row--compact]': "presentation() !== 'recent'",
    '[attr.aria-current]': "isCurrent() ? 'true' : null",
  },
  template: `
    <button class="track-row__play" type="button" (click)="activate()" [attr.aria-label]="actionLabel()">
      @if (showCover()) {
        <span class="track-cover-control">
          @if (track().coverUrl) { <img class="mini-cover" [appLazyCover]="track().coverUrl!" [coverSize]="128" alt=""> }
          @else { <span class="mini-cover">♫</span> }
          <app-icon [name]="isPlaying() ? 'pause' : 'play'" />
        </span>
      } @else {
        <span class="track-leading"><span>{{ position() }}</span><app-icon [name]="isPlaying() ? 'pause' : 'play'" /></span>
      }
    </button>
    <div class="track-row__copy">
      <button class="track-row__title" type="button" (click)="activate()" [attr.aria-label]="actionLabel()" [title]="displayTitle()">{{ displayTitle() }}</button>
      <div class="track-row__meta" [class.track-row__meta--same-artist]="sameArtist()" [class.track-row__meta--same-album]="sameAlbum()">
        @if (track().artistId) { <a class="track-row__artist" [routerLink]="['/artists', track().artistId]">{{ track().artist }}</a> }
        @else { <span class="track-row__artist">{{ track().artist }}</span> }
        @if (track().album) {
          <span class="track-row__separator" aria-hidden="true">·</span>
          @if (track().albumId) { <a class="track-row__album-name" [routerLink]="['/albums', track().albumId]">{{ track().album }}</a> }
          @else { <span class="track-row__album-name">{{ track().album }}</span> }
        }
      </div>
      @if(presentation() !== 'recent') {
        <div class="track-row__compact-status">
          @if(trailingText()){<span class="track-row__metric">{{ trailingText() }}</span>}
          @else if(showDuration()){<time>{{ durationLabel() }}</time>}
          <app-download-badge [reference]="track().id" />
          @if(isFavorite()){<span class="track-row__favorite-indicator" aria-label="En favoritos"><app-icon name="heart-filled" /></span>}
        </div>
      }
    </div>
    <div class="track-row__trailing">
      <button class="icon-button track-row__playlist" type="button" (click)="openOptions()" [attr.aria-label]="'Opciones para ' + track().title" title="Opciones de la canción"><app-icon name="more" /></button>
      <app-download-badge [reference]="track().id" />
      @if (trailingText()) { <time>{{ trailingText() }}</time> }
      @else if (showDuration()) { <time>{{ track().durationMs / 60000 | number:'1.0-0' }} min</time> }
      <button class="track-row__favorite" [class.track-row__favorite--active]="isFavorite()" type="button" (click)="toggleFavorite()" [disabled]="favorites.isPending(track().id)" [attr.aria-label]="isFavorite() ? 'Quitar ' + track().title + ' de favoritos' : 'Añadir ' + track().title + ' a favoritos'" [attr.aria-pressed]="isFavorite()"><app-icon [name]="isFavorite() ? 'heart-filled' : 'heart'" /></button>
    </div>
  `,
})
export class TrackRowComponent {
  protected readonly queueMenu=inject(QueueMenuService);
  private readonly playback = inject(PlaybackSyncService);
  protected readonly favorites = inject(FavoritesService);
  private readonly destroyRef = inject(DestroyRef);
  private menuFavoriteAction: (() => Promise<void>) | null = null;
  constructor() {
    this.destroyRef.onDestroy(() => {
      // A confirmed removal from Favorites destroys its row. Do not leave an
      // orphan menu capable of invoking the removed row again.
      if (this.menuFavoriteAction && this.queueMenu.favoriteAction() === this.menuFavoriteAction) this.queueMenu.close();
    });
  }
  public readonly track = input.required<Track>();
  public readonly position = input<number | null>(null);
  public readonly showCover = input(false);
  public readonly showDuration = input(true);
  public readonly presentation = input<'standard' | 'recent' | 'album'>('standard');
  public readonly albumContext = input<Pick<Album,'id'|'name'|'artist'|'artistId'> | null>(null);
  protected readonly sameAlbum = computed(() => this.presentation() === 'album' &&
    !!this.albumContext() && this.track().albumId === this.albumContext()!.id &&
    this.track().album.trim() === this.albumContext()!.name.trim());
  protected readonly sameArtist = computed(() => this.sameAlbum() &&
    !!this.track().artistId && this.track().artistId === this.albumContext()!.artistId &&
    this.track().artist.trim() === this.albumContext()!.artist.trim());
  public readonly trailingText = input<string | null>(null);
  public readonly playTrack = output<Track>();
  public readonly favoriteChange = output<boolean>();
  protected readonly durationLabel = computed(() => {
    const seconds = Math.max(0, Math.floor(this.track().durationMs / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  });

  protected readonly isCurrent = computed(() =>
    this.playback.snapshot()?.currentTrackRef === this.track().id,
  );
  protected readonly isPlaying = computed(() =>
    this.isCurrent() && this.playback.snapshot()?.status === 'playing',
  );
  protected readonly actionLabel = computed(() =>
    `${this.isPlaying() ? 'Pausar' : 'Reproducir'} ${this.displayTitle()}`,
  );
  protected readonly displayTitle = computed(() => {
    const track=this.track(),label=track.versionLabel;
    return label&&!track.title.toLocaleLowerCase().includes(label.toLocaleLowerCase())?`${track.title} · ${label}`:track.title;
  });
  protected readonly isFavorite = computed(() => this.favorites.isFavorite(this.track()));

  protected activate(): void {
    if (this.isCurrent()) {
      void this.playback.toggle();
      return;
    }
    this.playTrack.emit(this.track());
  }

  protected openOptions(): void {
    const track=this.track();
    this.menuFavoriteAction=() => this.toggleFavorite(track);
    this.queueMenu.open([track], this.presentation() !== 'recent', this.menuFavoriteAction);
  }

  protected async toggleFavorite(track=this.track()): Promise<void> {
    const favorite = await this.favorites.toggle(track);
    if (favorite !== null && !this.destroyRef.destroyed && this.track().id === track.id) this.favoriteChange.emit(favorite);
  }
}
