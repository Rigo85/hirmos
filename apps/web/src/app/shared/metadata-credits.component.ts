import {Component,Input} from '@angular/core';
import type {MetadataAttribution} from '@hirmos/contracts';

@Component({selector:'app-metadata-credits',standalone:true,template:`
  @if (entries.length) {
    <aside aria-label="Fuentes de información">
      @for (entry of entries; track entry.field) {
        <p><span>{{ labels[entry.field] }}:</span>
          @for (source of entry.sources; track $index; let last=$last) {
            @if (source.url) { <a [href]="source.url" target="_blank" rel="noopener noreferrer">{{ source.name }}</a> }
            @else { <span>{{ source.name }}</span> }
            @if (source.license) { <span> · {{ source.license }}</span> }
            @if (!last) { <span>; </span> }
          }
          @if (entry.historical) { <span class="historical"> · Información conservada</span> }
        </p>
      }
    </aside>
  }
`,styles:[`
  :host {display:block;min-width:0}
  aside {margin-top:1.5rem;padding-top:1rem;border-top:1px solid var(--border, #303236);font-size:.8rem;color:var(--muted, #9ca3af)}
  p {margin:.35rem 0;line-height:1.5;overflow-wrap:anywhere}
  p > span:first-child {margin-right:.3em}
  a {color:inherit;text-decoration:underline;text-underline-offset:3px}
  a:focus-visible {outline:2px solid currentColor;outline-offset:3px}
  .historical {font-style:italic}
`]})
export class MetadataCreditsComponent {
  @Input() public entries:MetadataAttribution[]=[];
  protected readonly labels:Record<MetadataAttribution['field'],string>={biography:'Biografía',image:'Imagen',genres:'Géneros',related:'Artistas relacionados',popular:'Canciones populares'};
}
