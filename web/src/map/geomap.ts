// MapLibre fog map on the Amazon Location style (used when /api/config returns mapStyleUrl).
import type { FogCell, LatLon } from '../../../shared/src/types';
import { geohashBounds } from '../../../shared/src/geo';
import type { MapPeer } from './stripmap';

type ML = typeof import('maplibre-gl');

export class GeoMap {
  private map: import('maplibre-gl').Map | null = null;
  private ready = false;
  constructor(private el: HTMLElement, private styleUrl: string, private route: LatLon[]) {}

  async init(): Promise<boolean> {
    try {
      const ml: ML = await import('maplibre-gl');
      await import('maplibre-gl/dist/maplibre-gl.css');
      const mid = this.route[Math.floor(this.route.length / 2)];
      this.map = new ml.Map({ container: this.el, style: this.styleUrl, center: [mid.lon, mid.lat], zoom: 10.2, attributionControl: { compact: true } });
      await new Promise<void>((ok, fail) => { this.map!.once('load', () => ok()); this.map!.once('error', (e) => fail(e)); setTimeout(() => fail(new Error('map timeout')), 12000); });
      const m = this.map;
      m.addSource('route', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: this.route.map((p) => [p.lon, p.lat]) } } });
      m.addLayer({ id: 'route', type: 'line', source: 'route', paint: { 'line-color': '#94a3b8', 'line-width': 5, 'line-opacity': 0.7 } });
      m.addSource('cells', { type: 'geojson', data: empty() });
      m.addLayer({ id: 'cells', type: 'fill', source: 'cells', paint: { 'fill-color': ['match', ['get', 'status'], 'confirmed', '#ef4444', 'reported', '#f5a623', 'clearing', '#38bdf8', '#64748b'], 'fill-opacity': 0.45 } });
      m.addLayer({ id: 'cells-line', type: 'line', source: 'cells', paint: { 'line-color': ['match', ['get', 'status'], 'confirmed', '#ef4444', 'reported', '#f5a623', 'clearing', '#38bdf8', '#64748b'], 'line-width': 2 } });
      m.addSource('cars', { type: 'geojson', data: empty() });
      m.addLayer({ id: 'cars', type: 'circle', source: 'cars', paint: { 'circle-radius': ['case', ['get', 'me'], 8, 5], 'circle-color': ['case', ['get', 'me'], '#34d399', '#a78bfa'], 'circle-stroke-width': 2, 'circle-stroke-color': '#0b1220' } });
      this.ready = true;
      return true;
    } catch (e) {
      console.warn('[dhundh] MapLibre unavailable, using strip map', e);
      return false;
    }
  }

  update(cells: FogCell[], me: LatLon, peers: (MapPeer & { pos: LatLon })[], follow: boolean) {
    if (!this.ready || !this.map) return;
    const m = this.map;
    (m.getSource('cells') as import('maplibre-gl').GeoJSONSource).setData({
      type: 'FeatureCollection',
      features: cells.filter((c) => c.status !== 'expired').map((c) => {
        const b = geohashBounds(c.cellId);
        return { type: 'Feature', properties: { status: c.status }, geometry: { type: 'Polygon', coordinates: [[[b.minLon, b.minLat], [b.maxLon, b.minLat], [b.maxLon, b.maxLat], [b.minLon, b.maxLat], [b.minLon, b.minLat]]] } };
      }),
    });
    (m.getSource('cars') as import('maplibre-gl').GeoJSONSource).setData({
      type: 'FeatureCollection',
      features: [
        ...peers.map((p) => ({ type: 'Feature' as const, properties: { me: false }, geometry: { type: 'Point' as const, coordinates: [p.pos.lon, p.pos.lat] } })),
        { type: 'Feature', properties: { me: true }, geometry: { type: 'Point', coordinates: [me.lon, me.lat] } },
      ],
    });
    if (follow) m.easeTo({ center: [me.lon, me.lat + 0.02], duration: 900 });
  }
}

function empty(): { type: 'FeatureCollection'; features: [] } { return { type: 'FeatureCollection', features: [] }; }
