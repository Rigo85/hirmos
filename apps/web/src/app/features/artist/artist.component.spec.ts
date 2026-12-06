import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import type { ArtistDetail, Track } from '@hirmos/contracts';
import { BehaviorSubject } from 'rxjs';
import { PlaybackSyncService } from '../../core/playback-sync.service';
import { ArtistComponent } from './artist.component';

describe('ArtistComponent', () => {
  const selectContext = vi.fn();
  let route: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

  beforeEach(async () => {
    selectContext.mockReset();
    route = new BehaviorSubject(convertToParamMap({ id: 'artist-id' }));
    await TestBed.configureTestingModule({
      imports: [ArtistComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { paramMap: route },
        },
        {
          provide: PlaybackSyncService,
          useValue: {
            selectContext,
            snapshot: signal({ currentTrackRef: null, status: 'paused' }),
            toggle: vi.fn(),
          },
        },
      ],
    }).compileComponents();
  });

  it('renders the complete popular-track list inside its scrollable viewport and plays it as context', async () => {
    const fixture = TestBed.createComponent(ArtistComponent);
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http
      .expectOne('/api/library/artists/artist-id')
      .flush(artistWithPopularTracks(8));
    await fixture.whenStable();
    http.expectOne('/api/library/artists/artist-id/genres').flush({
      genres: [
        { name: 'Rock', browsable: true, reference: 'rock' },
        { name: 'Grunge', browsable: false, reference: null },
      ],
    });
    await fixture.whenStable();
    fixture.detectChanges();

    expect(popularTrackButtons(fixture.nativeElement)).toHaveLength(8);
    expect(fixture.nativeElement.querySelector('.popular-tracks-count').textContent)
      .toContain('8 canciones');
    expect(fixture.nativeElement.querySelector('.popular-tracks-toggle')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.artist-hero .tag-list a')).toHaveLength(1);
    expect(fixture.nativeElement.querySelectorAll('.artist-hero .tag-list span')).toHaveLength(1);

    popularTrackButtons(fixture.nativeElement)[6].click();
    expect(selectContext).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'track-8' })]),
      6,
      'artist',
      'artist-id',
    );
  });
  it('shows a reviewed version and queues only the visible local IDs without rewriting the track title',async()=>{
    const fixture=TestBed.createComponent(ArtistComponent);fixture.detectChanges();
    const http=TestBed.inject(HttpTestingController),artist=artistWithPopularTracks(2);
    artist.topTracks[0]={...artist.topTracks[0]!,title:'A song',versionLabel:'Live'};
    http.expectOne('/api/library/artists/artist-id').flush(artist);await fixture.whenStable();
    http.expectOne('/api/library/artists/artist-id/genres').flush({genres:[]});await fixture.whenStable();fixture.detectChanges();
    const buttons=popularTrackButtons(fixture.nativeElement);expect(buttons).toHaveLength(2);
    expect(buttons[0].textContent).toContain('A song · Live');expect(buttons[0].getAttribute('aria-label')).toContain('Live');
    buttons[0].click();expect(selectContext).toHaveBeenCalledWith(artist.topTracks,0,'artist','artist-id');
    expect(artist.topTracks[0].title).toBe('A song');
  });
  for (const lateError of [false, true]) {
    it(`ignores stale artist ${lateError ? 'failure' : 'success'} after navigating`, async () => {
      const fixture = TestBed.createComponent(ArtistComponent);
      fixture.detectChanges();
      const http = TestBed.inject(HttpTestingController);
      const old = http.expectOne('/api/library/artists/artist-id');
      route.next(convertToParamMap({ id: 'second' }));
      http.expectOne('/api/library/artists/second').flush({ ...artistWithPopularTracks(0), id: 'preferred', name: 'Current artist', songCount: 126 });
      await fixture.whenStable();
      http.expectOne('/api/library/artists/preferred/genres').flush({ genres: [] });
      if (lateError) old.flush({}, { status: 503, statusText: 'Unavailable' });
      else old.flush(artistWithPopularTracks(0));
      await fixture.whenStable();fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('h1').textContent).toBe('Current artist');
      expect(fixture.nativeElement.querySelector('.artist-hero .muted').textContent).toContain('126 canciones');
      expect(fixture.nativeElement.querySelector('.form-error')).toBeNull();
      http.match(r=>r.url.endsWith('/tracks')).forEach(r=>r.flush({tracks:[],nextCursor:null}));http.verify();
    });
  }
  it('does not invent zero songs before a catalog count is available', async () => {
    const fixture = TestBed.createComponent(ArtistComponent);fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne('/api/library/artists/artist-id').flush(artistWithPopularTracks(0));
    await fixture.whenStable();
    http.expectOne('/api/library/artists/artist-id/genres').flush({ genres: [] });
    await fixture.whenStable();fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.artist-hero .muted').textContent).not.toContain('0 canciones');
    expect(fixture.nativeElement.textContent).toContain('No hay álbumes atribuidos');
  });
  it('ignores a late detail after destroying the view', async () => {
    const fixture = TestBed.createComponent(ArtistComponent);fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    const pending = http.expectOne('/api/library/artists/artist-id');
    fixture.destroy();pending.flush(artistWithPopularTracks(0));
    await fixture.whenStable();http.expectNone('/api/library/artists/artist-id/genres');
  });

  it('shows provider-neutral attribution with its license and distinguishes preserved historical information',async()=>{
    const fixture=TestBed.createComponent(ArtistComponent);fixture.detectChanges();
    const http=TestBed.inject(HttpTestingController);
    http.expectOne('/api/library/artists/artist-id').flush({...artistWithPopularTracks(0),biography:'Una biografía.',
      externalUrl:'https://example.test/artist',metadataAttribution:[
        {field:'biography',historical:false,sources:[{name:'Otro proveedor',url:'https://example.test/credit',license:'CC BY-SA'}]},
        {field:'genres',historical:false,sources:[{name:'Géneros anteriores',url:null,license:null}]},
        {field:'image',historical:true,sources:[{name:'OpenSubsonic',url:null,license:null}]}
      ]});
    await fixture.whenStable();http.expectOne('/api/library/artists/artist-id/genres').flush({genres:[],metadataAttribution:[]});
    await fixture.whenStable();fixture.detectChanges();
    const credits:HTMLElement=fixture.nativeElement.querySelector('[aria-label="Fuentes de información"]');
    expect(credits.textContent).toContain('Otro proveedor');expect(credits.textContent).toContain('CC BY-SA');
    expect(credits.textContent).toContain('Información conservada');
    expect(credits.textContent).not.toContain('Géneros anteriores');
    expect(credits.querySelector('a')?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(fixture.nativeElement.textContent).not.toContain('Más información en Last.fm');
    expect(fixture.nativeElement.textContent).toContain('Más información');http.match(r=>r.url.endsWith('/tracks')).forEach(r=>r.flush({tracks:[],nextCursor:null}));http.verify();
  });

  it('shows and plays a catalog song without albums or popular ranking, then appends more',async()=>{
    const fixture=TestBed.createComponent(ArtistComponent);fixture.detectChanges();const http=TestBed.inject(HttpTestingController);
    http.expectOne('/api/library/artists/artist-id').flush({...artistWithPopularTracks(0),songCount:2});await fixture.whenStable();
    http.expectOne('/api/library/artists/artist-id/genres').flush({genres:[]});
    const songs=artistWithPopularTracks(2).topTracks;
    http.expectOne(r=>r.url.endsWith('/tracks')).flush({tracks:[songs[0]],nextCursor:'1'});await fixture.whenStable();fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Canciones en tu biblioteca');expect(fixture.nativeElement.textContent).not.toContain('Canciones populares');
    fixture.nativeElement.querySelector('.track-row__title').click();expect(selectContext).toHaveBeenCalledWith([songs[0]],0,'artist','artist-id');
    fixture.nativeElement.querySelector('.load-more button').click();http.expectOne(r=>r.url.endsWith('/tracks')&&r.params.get('cursor')==='1').flush({tracks:[songs[1]],nextCursor:null});
    await fixture.whenStable();fixture.detectChanges();expect(fixture.nativeElement.querySelectorAll('.track-row__title')).toHaveLength(2);http.verify();
  });
  it('ignores tracks returning from a previous artist',async()=>{
    const fixture=TestBed.createComponent(ArtistComponent);fixture.detectChanges();const http=TestBed.inject(HttpTestingController);
    http.expectOne('/api/library/artists/artist-id').flush(artistWithPopularTracks(0));await fixture.whenStable();
    http.expectOne('/api/library/artists/artist-id/genres').flush({genres:[]});const old=http.expectOne(r=>r.url.endsWith('/tracks'));
    route.next(convertToParamMap({id:'second'}));http.expectOne('/api/library/artists/second').flush({...artistWithPopularTracks(0),id:'second'});await fixture.whenStable();
    http.expectOne('/api/library/artists/second/genres').flush({genres:[]});http.expectOne(r=>r.url==='/api/library/artists/second/tracks').flush({tracks:[],nextCursor:null});old.flush({tracks:artistWithPopularTracks(1).topTracks,nextCursor:null});
    await fixture.whenStable();fixture.detectChanges();expect(fixture.nativeElement.querySelector('.track-row__title')).toBeNull();http.verify();
  });

});

function popularTrackButtons(root: HTMLElement): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('#artist-popular-tracks .track-row__title'));
}

function artistWithPopularTracks(count: number): ArtistDetail {
  return {
    id: 'artist-id', name: 'Artista', coverUrl: null, albumCount: 0, favorite: false,
    albums: [], genres: [], biography: null, externalUrl: null, similarArtists: [],
    topTracks: Array.from({ length: count }, (_, index): Track => ({
      id: `track-${index + 1}`,
      title: `Canción ${index + 1}`,
      artist: 'Artista',
      artistId: 'artist-id',
      album: 'Álbum',
      albumId: 'album-id',
      durationMs: 180_000,
      coverUrl: null,
      year: 2026,
      genres: [],
      favorite: false,
    })),
  };
}
