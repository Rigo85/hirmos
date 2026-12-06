import { HttpClient } from '@angular/common/http';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type { ArtistDetail, ArtistGenreTagsResponse, TrackListResponse, Track } from '@hirmos/contracts';
import { firstValueFrom } from 'rxjs';
import { PlaybackSyncService } from '../../core/playback-sync.service';
import { TrackRowComponent } from '../../shared/track-row.component';
import { LazyCoverDirective } from '../../shared/lazy-cover.directive';
import { MetadataCreditsComponent } from '../../shared/metadata-credits.component';

@Component({ selector: 'app-artist', imports: [RouterLink, TrackRowComponent, LazyCoverDirective,MetadataCreditsComponent], templateUrl: './artist.component.html' })
export class ArtistComponent {
  private readonly http = inject(HttpClient);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly playback = inject(PlaybackSyncService);
  protected readonly artist = signal<ArtistDetail | null>(null);
  protected readonly songCount = computed(() =>
    this.artist()?.songCount ?? null,
  );
  protected readonly error = signal<string | null>(null);
  protected readonly libraryTracks = signal<Track[]>([]);
  protected readonly tracksCursor = signal<string|null>(null);
  protected readonly tracksLoading = signal(false);
  protected readonly tracksError = signal<string|null>(null);
  protected playLibraryTrack(track:Track):void {
    const artist=this.artist();if(!artist)return;
    void this.playback.selectContext(this.libraryTracks(),this.libraryTracks().findIndex(t=>t.id===track.id),'artist',artist.id);
  }
  protected async loadTracks(cursor?:string):Promise<void>{
    const artist=this.artist(),version=this.loadVersion;if(!artist||this.tracksLoading())return;
    this.tracksLoading.set(true);this.tracksError.set(null);
    try{const result=await firstValueFrom(this.http.get<TrackListResponse>(`/api/library/artists/${encodeURIComponent(artist.id)}/tracks`,{params:{limit:50,...(cursor?{cursor}:{})}}));
      if(this.destroyRef.destroyed||version!==this.loadVersion)return;
      this.libraryTracks.update(current=>cursor?[...current,...result.tracks]:result.tracks);this.tracksCursor.set(result.nextCursor);
    }catch{if(!this.destroyRef.destroyed&&version===this.loadVersion)this.tracksError.set('No pudimos cargar las canciones.');}
    finally{if(version===this.loadVersion)this.tracksLoading.set(false);}
  }
  private loadVersion = 0;
  protected languageName(language:string):string {
    try{return new Intl.DisplayNames(['es'],{type:'language'}).of(language)??language;}catch{return language;}
  }
  public constructor() {
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const id = params.get('id'); if (id) void this.load(id);
    });
  }
  protected play(track: Track): void {
    const artist = this.artist();
    if (!artist) return;
    void this.playback.selectContext(
      artist.topTracks,
      artist.topTracks.findIndex((item) => item.id === track.id),
      'artist',
      artist.id,
    );
  }
  private async load(id: string): Promise<void> {
    const version = ++this.loadVersion;
    this.artist.set(null); this.error.set(null);
    this.libraryTracks.set([]);this.tracksCursor.set(null);this.tracksLoading.set(false);this.tracksError.set(null);
    try {
      const artist = await firstValueFrom(this.http.get<ArtistDetail>(`/api/library/artists/${encodeURIComponent(id)}`));
      if (this.destroyRef.destroyed || version !== this.loadVersion) return;
      this.artist.set(artist);
      void this.loadGenres(artist.id, version);
      void this.loadTracks();
    }
    catch {
      if (!this.destroyRef.destroyed && version === this.loadVersion) this.error.set('No pudimos abrir este artista.');
    }
  }

  private async loadGenres(id: string, version: number): Promise<void> {
    try {
      const response = await firstValueFrom(this.http.get<ArtistGenreTagsResponse>(
        `/api/library/artists/${encodeURIComponent(id)}/genres`,
      ));
      const current = this.artist();
      if (current && !this.destroyRef.destroyed && version === this.loadVersion) {
        this.artist.set({ ...current, genres: response.genres,
          ...(response.metadataAttribution ? {metadataAttribution:[
            ...(current.metadataAttribution??[]).filter(entry=>entry.field!=='genres'),
            ...response.metadataAttribution.filter(entry=>entry.field==='genres'),
          ]}:{}),
        });
      }
    } catch {
      // Local OpenSubsonic genres remain usable when public metadata is unavailable.
    }
  }
}
