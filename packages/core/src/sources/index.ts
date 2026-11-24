import type { SourceId } from "../rules.js";
import { FixtureQuakes } from "./fixture.js";
import { FixtureSeries } from "./series.js";
import type { SourceAdapter } from "./types.js";
import { UsgsEarthquakes, type UsgsOptions } from "./usgs.js";

export * from "./types.js";
export * from "./catalog.js";
export * from "./usgs.js";
export * from "./fixture.js";
export * from "./series.js";

export interface SourceSet {
  get(id: SourceId): SourceAdapter;
  fixture: FixtureQuakes;
  usgs: UsgsEarthquakes;
  weather: FixtureSeries;
  hydro: FixtureSeries;
}

export function createSources(opts: { usgs?: UsgsOptions; fixture?: { revisionLagMs?: number } } = {}): SourceSet {
  const usgs = new UsgsEarthquakes(opts.usgs);
  const fixture = new FixtureQuakes(opts.fixture);
  const weather = new FixtureSeries("fixture.weather");
  const hydro = new FixtureSeries("fixture.hydro");
  return {
    usgs,
    fixture,
    weather,
    hydro,
    get(id) {
      switch (id) {
        case "usgs.earthquakes":
          return usgs;
        case "fixture.weather":
          return weather;
        case "fixture.hydro":
          return hydro;
        default:
          return fixture;
      }
    },
  };
}
