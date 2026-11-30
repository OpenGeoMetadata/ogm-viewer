import { MercatorCoordinate, type LngLatBoundsLike } from 'maplibre-gl';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { PMTiles, TileType, type Header } from 'pmtiles';

import { boundsOverlap, readBounds } from './geometry';

type Bounds = [number, number, number, number];
export type OpeningView = { bounds: LngLatBoundsLike; latitude?: number };

const NEAR_GLOBAL = 350;
const MAX_COMPACT_SPAN = 40;
const CONTINENTAL_SPAN = 120;
const MAX_MERCATOR_LAT = 85.051129;

// Project each connected line or ring onto longitude. Overlapping runs
// count once, so clusters of separate features cannot inflate the result.
function spansContinentalWindow(intervals: [number, number][]): boolean {
  intervals.sort((a, b) => a[0] - b[0]);
  let start = Infinity,
    end = -Infinity;
  for (const [west, east] of intervals) {
    if (west > end) start = west;
    end = Math.max(end, east);
    if (end - start >= CONTINENTAL_SPAN) return true;
  }
  return false;
}

// In equal-area coordinates (longitude, sine of latitude), polygon area is
// proportional to surface coverage. Signed ring moments subtract interior holes.
function polygonFootprint(tile: VectorTile, polygonsOnly = false) {
  let area = 0,
    areaSquared = 0,
    latitudeMoment = 0;
  for (const layer of Object.values(tile.layers)) {
    for (let i = 0; i < layer.length; i++) {
      const feature = layer.feature(i);
      if (feature.type !== 3) {
        if (polygonsOnly) return;
        continue;
      }
      let featureArea = 0,
        featureMoment = 0;
      for (const ring of feature.loadGeometry()) {
        let previousX = 0,
          previousY = 0;
        for (let j = 0; j < ring.length; j++) {
          // A ring is continuous in tile space, including the date-line buffer.
          const x = (ring[j].x - ring[0].x) / layer.extent;
          const y = Math.tanh(Math.PI * (1 - (2 * ring[j].y) / layer.extent));
          if (j > 0) {
            const cross = x * previousY - previousX * y;
            featureArea += cross;
            featureMoment += ((previousY + y) * cross) / 3;
          }
          previousX = x;
          previousY = y;
        }
      }
      if (featureArea > 0) {
        area += featureArea;
        areaSquared += featureArea * featureArea;
        latitudeMoment += featureMoment;
      }
    }
  }
  if (!area) return;
  const footprintLat = (Math.asin(Math.max(-1, Math.min(1, latitudeMoment / area))) * 180) / Math.PI;
  return {
    latitude: footprintLat,
    effectiveCount: (area * area) / areaSquared,
  };
}

function footprintCenterY(latitude: number, top: number, bottom: number) {
  const y = MercatorCoordinate.fromLngLat([0, latitude]).y;
  return 0.75 * Math.max(top, Math.min(y, bottom)) + (0.25 * (top + bottom)) / 2;
}

function polygonFrame(tile: VectorTile, bounds: Bounds): Bounds {
  const footprint = polygonFootprint(tile);
  if (!footprint) return bounds;
  const [west, south, east, north] = bounds;
  const top = MercatorCoordinate.fromLngLat([0, north]).y;
  const bottom = MercatorCoordinate.fromLngLat([0, south]).y;
  const centerY = footprintCenterY(footprint.latitude, top, bottom);
  const scale = footprint.effectiveCount >= 100 ? 0.75 : 1;
  const height = (bottom - top) * scale;
  const northY = Math.max(0, Math.min(1 - height, centerY - height / 2));
  const inset = ((east - west) * (1 - scale)) / 2;
  return [west + inset, new MercatorCoordinate(0, northY + height).toLngLat().lat, east - inset, new MercatorCoordinate(0, northY).toLngLat().lat];
}

function sampledFootprint(tile: VectorTile, header: Header): Bounds | undefined {
  const connected: [number, number][] = [];
  let west = Infinity,
    east = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    count = 0;
  for (const layer of Object.values(tile.layers)) {
    for (let i = 0; i < layer.length; i++) {
      const feature = layer.feature(i);
      const parts = feature.loadGeometry();
      if (parts.some(part => part.length)) count++;
      for (const part of parts) {
        let partWest = Infinity,
          partEast = -Infinity;
        let previous: number | undefined;
        for (const point of part) {
          const raw = (point.x / layer.extent) * 360 - 180;
          // A line across the world must not collapse to two nearby endpoints.
          if (previous !== undefined && Math.abs(raw - previous) > 180) return;
          previous = raw;
          const lon = raw + 360 * Math.round((header.centerLon - raw) / 360);
          partWest = Math.min(partWest, lon);
          partEast = Math.max(partEast, lon);
          minY = Math.min(minY, point.y / layer.extent);
          maxY = Math.max(maxY, point.y / layer.extent);
        }
        west = Math.min(west, partWest);
        east = Math.max(east, partEast);
        if (east - west > 180) return;
        if (feature.type !== 1 && partWest < partEast) connected.push([partWest, partEast]);
      }
    }
  }
  const centerY = MercatorCoordinate.fromLngLat([header.centerLon, header.centerLat]).y;
  if (header.centerLon < west || header.centerLon > east || centerY < minY || centerY > maxY) return;
  const compact = east - west <= MAX_COMPACT_SPAN && header.maxLat - header.minLat <= MAX_COMPACT_SPAN;
  // Broad layers already occupy much of a hemisphere. A small margin
  // preserves detail and avoids fitting unnecessarily close to the poles.
  if (!compact) {
    if (!spansContinentalWindow(connected)) return;
    return polygonFrame(tile, [west - 3, Math.max(-MAX_MERCATOR_LAT, header.minLat - 2), east + 3, Math.min(MAX_MERCATOR_LAT, header.maxLat + 2)]);
  }
  if (count < 3) return;
  const lonPad = Math.max(0.5, (east - west) * 0.1);
  const latPad = Math.max(0.5, (header.maxLat - header.minLat) * 0.1);
  return [west - lonPad, Math.max(-MAX_MERCATOR_LAT, header.minLat - latPad), east + lonPad, Math.min(MAX_MERCATOR_LAT, header.maxLat + latPad)];
}

// Share the renderer's checked source and directory cache. Only the optional
// sample has a byte budget; normal higher-zoom rendering is unaffected.
async function sampleWorldTile<T>(archive: PMTiles, header: Header, measure: (tile: VectorTile) => T): Promise<T | undefined> {
  if (header.minZoom !== 0 || header.tileType !== TileType.Mvt) return;
  const source = archive.source;
  const sample = new PMTiles(
    {
      getKey: () => source.getKey(),
      getBytes(offset, length, signal, etag) {
        if (length > 512 * 1024) throw new Error('World tile exceeds preview budget');
        return source.getBytes(offset, length, signal, etag);
      },
    },
    archive.cache,
    archive.decompress,
  );
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tile = await Promise.race([
      sample.getZxy(0, 0, 0, controller.signal),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(undefined);
        }, 1000);
      }),
    ]);
    if (tile && tile.data.byteLength <= 1024 * 1024) return measure(new VectorTile(new PbfReader(new Uint8Array(tile.data))));
  } catch {
    // An unavailable tile still leaves the header hint or ordinary fit.
  } finally {
    clearTimeout(timer);
  }
}

export async function pmtilesOpeningView(archive: PMTiles, header: Header, declared?: LngLatBoundsLike): Promise<OpeningView | undefined> {
  if (header.tileType !== TileType.Mvt) return;
  const extent: Bounds = [header.minLon, header.minLat, header.maxLon, header.maxLat];
  if (!extent.every(Number.isFinite) || header.minLat > header.maxLat || Math.abs(header.minLon) > 180 || Math.abs(header.maxLon) > 180) return;
  const coverage = readBounds(extent);
  if (!coverage || (declared && !boundsOverlap(declared, coverage))) return;
  const catalog = declared && readBounds(declared);
  const isRegional = (b: typeof coverage) => b.getEast() - b.getWest() < NEAR_GLOBAL;
  if (isRegional(coverage)) {
    const bounds = catalog && isRegional(catalog) ? catalog : coverage;
    const south = bounds.getSouth(),
      north = bounds.getNorth();
    const fallback = catalog && !isRegional(catalog) ? { bounds } : undefined;
    if (south <= -MAX_MERCATOR_LAT || north >= MAX_MERCATOR_LAT) return fallback;
    const footprint = await sampleWorldTile(archive, header, tile => polygonFootprint(tile, true));
    if (!footprint || footprint.latitude < south || footprint.latitude > north) return fallback;
    const y = footprintCenterY(footprint.latitude, MercatorCoordinate.fromLngLat([0, north]).y, MercatorCoordinate.fromLngLat([0, south]).y);
    return { bounds, latitude: new MercatorCoordinate(0, y).toLngLat().lat };
  }
  if (catalog && isRegional(catalog)) return;
  const { centerLon, centerLat, centerZoom } = header;
  const longitude = centerLon < coverage.getWest() ? centerLon + 360 : centerLon;
  if (
    !Number.isFinite(centerLon) ||
    !Number.isFinite(centerLat) ||
    Math.abs(centerLon) > 180 ||
    Math.abs(centerLat) > MAX_MERCATOR_LAT ||
    longitude < coverage.getWest() ||
    longitude > coverage.getEast() ||
    centerLat < header.minLat ||
    centerLat > header.maxLat ||
    (centerLon === 0 && centerLat === 0 && centerZoom === 0)
  )
    return;
  const sampled = await sampleWorldTile(archive, header, tile => sampledFootprint(tile, header));
  if (sampled) return { bounds: sampled };
  // Fit a continental window to the available pixels. Symmetric Mercator
  // offsets keep the suggested latitude centered when MapLibre fits bounds.
  const y = MercatorCoordinate.fromLngLat([centerLon, centerLat]).y;
  const halfHeight = 1 / 10;
  const northY = Math.max(0, Math.min(1 - 2 * halfHeight, y - halfHeight));
  return {
    bounds: [
      centerLon - CONTINENTAL_SPAN / 2,
      new MercatorCoordinate(0, northY + 2 * halfHeight).toLngLat().lat,
      centerLon + CONTINENTAL_SPAN / 2,
      new MercatorCoordinate(0, northY).toLngLat().lat,
    ],
  };
}
