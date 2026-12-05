import { HttpClient } from '@angular/common/http';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type { ArtistDetail, ArtistGenreTagsResponse, Track } from '@hirmos/contracts';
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
  private loadVersion = 0;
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
    try {
      const artist = await firstValueFrom(this.http.get<ArtistDetail>(`/api/library/artists/${encodeURIComponent(id)}`));
      if (this.destroyRef.destroyed || version !== this.loadVersion) return;
      this.artist.set(artist);
      void this.loadGenres(artist.id, version);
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
