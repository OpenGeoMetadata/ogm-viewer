import { afterEach, describe, expect, it, vi } from '@stencil/vitest';
import { PMTiles, TileType, type Header } from 'pmtiles';
import { PbfWriter } from 'pbf';
import { LngLatBounds } from 'maplibre-gl';
import { pmtilesOpeningView } from './pmtiles-opening-view';

const archive = new PMTiles('https://example.test/map.pmtiles');
const header = (overrides: Partial<Header> = {}) =>
  ({
    tileType: TileType.Mvt,
    minZoom: 0,
    minLon: -180,
    maxLon: 180,
    minLat: -15,
    maxLat: 77,
    centerLon: -84.375,
    centerLat: 36.466,
    centerZoom: 5,
    ...overrides,
  }) as Header;

function sampleFeatures(features: number[][]) {
  const tile = new PbfWriter();
  tile.writeMessage(
    3,
    (_, layer) => {
      layer.writeStringField(1, 'sample');
      layer.writeVarintField(15, 2);
      for (const coordinates of features) {
        layer.writeMessage(
          2,
          ([x, y, width, height], feature) => {
            const geometry = [9, 2 * x, 2 * y]; // MoveTo
            if (height) {
              // Three LineTo segments around a clockwise rectangle, then ClosePath.
              geometry.push(26, 2 * width, 0, 0, 2 * height, 2 * width - 1, 0, 15);
            } else if (width) geometry.push(10, 2 * width, 0);
            feature.writeVarintField(3, height ? 3 : width ? 2 : 1);
            feature.writePackedVarint(4, geometry);
          },
          coordinates,
        );
      }
    },
    undefined,
  );
  return { data: new Uint8Array(tile.finish()).buffer };
}

describe('PMTiles opening view', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const sample = (features: number[][]) => vi.spyOn(PMTiles.prototype, 'getZxy').mockResolvedValue(sampleFeatures(features));
  const fitted = async (h: Header) => LngLatBounds.convert((await pmtilesOpeningView(archive, h))!.bounds);

  it('opens a dispersed airport layer at a continental scale around the suggested center', async () => {
    const read = sample([
      [2320, 500],
      [3050, 1200],
      [4160, 2000],
    ]);
    const b = await fitted(header());
    expect(b.getCenter().lng).toBeCloseTo(-84.375);
    expect(b.getEast() - b.getWest()).toBeCloseTo(120);
    expect(b.contains([-124, 48])).toBe(true);
    expect(b.contains([-67, 45])).toBe(true);
    expect(read).toHaveBeenCalledOnce();
  });

  it('keeps a compact footprint together across the antimeridian', async () => {
    sample([
      [3950, 2400],
      [4088, 2548],
      [42, 2690],
    ]);
    const b = await fitted(header({ centerLon: 174, centerLat: -40, minLat: -53, maxLat: -29 }));
    expect(b.getWest()).toBeGreaterThan(155);
    expect(b.getEast()).toBeGreaterThan(180);
    expect(b.getEast() - b.getWest()).toBeLessThan(24);
    expect(b.getSouth()).toBeLessThan(-53);
    expect(b.getNorth()).toBeGreaterThan(-29);
  });

  it('fits a broad connected footprint and zooms closer when it is divided into many comparable districts', async () => {
    const read = sample([[2300, 1400, 1536, 450]]);
    const h = header({ centerLon: 100, centerLat: 40, minLat: 15, maxLat: 83 });
    const whole = await fitted(h);
    expect(whole.getEast() - whole.getWest()).toBeCloseTo((1536 / 4096) * 360 + 6);
    read.mockResolvedValue(sampleFeatures(Array.from({ length: 128 }, (_, i) => [2300 + i * 12, 1400, 12, 450])));
    const districts = await fitted(h);
    expect(districts.getEast() - districts.getWest()).toBeCloseTo(0.75 * (whole.getEast() - whole.getWest()));
    expect(districts.getCenter().lng).toBeCloseTo(whole.getCenter().lng);
  });

  it('preserves regional bounds and suggests a pan only for polygon layers', async () => {
    const h = header({ minLon: 20, maxLon: 160, minLat: 15, maxLat: 80 });
    const b = new LngLatBounds([20, 15, 160, 80]);
    const read = sample([[2300, 1400, 1500, 450]]);
    const camera = await pmtilesOpeningView(archive, h, b);
    expect(LngLatBounds.convert(camera!.bounds).toArray()).toEqual(b.toArray());
    expect(camera!.latitude).toBeGreaterThan(15);
    expect(camera!.latitude).toBeLessThan(50);
    read.mockResolvedValue(
      sampleFeatures([
        [2300, 1400, 1500, 450],
        [2900, 1200],
      ]),
    );
    expect(await pmtilesOpeningView(archive, h, b)).toBeUndefined();
  });

  it('preserves specific catalog bounds, invalid hints, unsupported tiles, and disjoint-coverage handling', async () => {
    const read = sample([]);
    expect(await pmtilesOpeningView(archive, header(), [-105, 30, -95, 40])).toBeUndefined();
    expect(await pmtilesOpeningView(archive, header({ centerLon: 0, centerLat: 0, centerZoom: 0 }))).toBeUndefined();
    expect(await pmtilesOpeningView(archive, header({ tileType: TileType.Mlt }))).toBeUndefined();
    expect(await pmtilesOpeningView(archive, header({ minLon: 10, maxLon: 20 }), [-110, 30, -100, 40])).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('falls back to the suggested center when a world tile is malformed or over budget', async () => {
    const read = vi.spyOn(PMTiles.prototype, 'getZxy').mockResolvedValue({ data: new Uint8Array([255, 255, 255, 255]).buffer });
    expect((await fitted(header())).getCenter().lng).toBeCloseTo(-84.375);
    read.mockResolvedValue({ data: new ArrayBuffer(1024 * 1024 + 1) });
    expect((await fitted(header())).getCenter().lng).toBeCloseTo(-84.375);
  });

  it('aborts a slow world tile and opens around the publisher hint', async () => {
    vi.useFakeTimers();
    const read = vi.spyOn(PMTiles.prototype, 'getZxy').mockImplementation(() => new Promise(() => {}));
    const camera = fitted(header());
    await vi.advanceTimersByTimeAsync(1001);
    expect((await camera).getCenter().lng).toBeCloseTo(-84.375);
    expect(read.mock.calls[0][3]?.aborted).toBe(true);
  });
});
