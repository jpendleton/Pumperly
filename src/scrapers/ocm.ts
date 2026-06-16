import { BaseScraper, type RawFuelPrice, type RawStation } from "./base";

// ---------------------------------------------------------------------------
// OpenChargeMap (OCM) — EV charging station scraper
// ---------------------------------------------------------------------------
// API: https://api.openchargemap.io/v3/poi/
// Covers all countries. Used as the universal EV data source.
// API key required, passed as X-API-Key header.
// License: Open Data Commons Open Database License (ODbL)
// ---------------------------------------------------------------------------

const BASE_URL = "https://api.openchargemap.io/v3/poi/";
const API_KEY = process.env.PUMPERLY_OCM_API_KEY ?? "";
const MAX_RESULTS = 5000; // Keep moderate to avoid OCM timeouts

// Countries where a single OCM countrycode query would exceed MAX_RESULTS.
// Each entry defines a lat/lon bounding grid with overlapping radius circles,
// mirroring the tiling approach used by the Germany (Tankerkoenig) scraper.
// Grid points near borders are still filtered by countrycode, so foreign
// stations are excluded even when a radius circle crosses a border.
// Note: Alaska and Hawaii are not covered by the US grid below — the
// continental US accounts for the overwhelming majority of chargers.
const TILED_GRIDS: Record<string, {
  latMin: number; latMax: number; lonMin: number; lonMax: number;
  latStep: number; lonStep: number; radiusKm: number;
}> = {
  // Continental US bbox: lat 24.5–49.5, lon -125 to -66
  // 2.5° lat × 3.5° lon steps with 200km radius ensures overlap.
  // ~10 × 17 = ~170 queries; well within capacity for ~70K US chargers.
  US: { latMin: 24.5, latMax: 49.5, lonMin: -125, lonMax: -66, latStep: 2.5, lonStep: 3.5, radiusKm: 200 },
};

interface OCMConnection {
  ConnectionTypeID: number;
  ConnectionType?: { Title: string };
  StatusTypeID?: number;
  LevelID?: number;
  Level?: { Title: string };
  PowerKW?: number;
  Quantity?: number;
}

interface OCMAddressInfo {
  Title?: string;
  AddressLine1?: string;
  Town?: string;
  StateOrProvince?: string;
  Postcode?: string;
  CountryID?: number;
  Country?: { ISOCode: string; Title: string };
  Latitude: number;
  Longitude: number;
}

interface OCMOperatorInfo {
  Title?: string;
}

interface OCMPOI {
  ID: number;
  UUID?: string;
  OperatorInfo?: OCMOperatorInfo;
  AddressInfo: OCMAddressInfo;
  Connections?: OCMConnection[];
  NumberOfPoints?: number;
  StatusTypeID?: number;
  DateLastStatusUpdate?: string;
  DataProviderID?: number;
}

export class OCMScraper extends BaseScraper {
  readonly country: string;
  readonly source = "ocm";

  constructor(country: string) {
    super();
    this.country = country;
  }

  async fetch(): Promise<{ stations: RawStation[]; prices: RawFuelPrice[] }> {
    if (!API_KEY) {
      console.warn(`[${this.source}] PUMPERLY_OCM_API_KEY not set, skipping`);
      return { stations: [], prices: [] };
    }

    const grid = TILED_GRIDS[this.country];
    const stationMap = new Map<string, RawStation>();

    if (grid) {
      // Tiled fetch for large countries: iterate a grid of overlapping radius queries.
      const tiles: Array<{ lat: number; lon: number }> = [];
      for (let lat = grid.latMin; lat <= grid.latMax; lat += grid.latStep) {
        for (let lon = grid.lonMin; lon <= grid.lonMax; lon += grid.lonStep) {
          tiles.push({ lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000 });
        }
      }

      for (let i = 0; i < tiles.length; i++) {
        const { lat, lon } = tiles[i];
        const url = new URL(BASE_URL);
        url.searchParams.set("output", "json");
        url.searchParams.set("countrycode", this.country);
        url.searchParams.set("latitude", String(lat));
        url.searchParams.set("longitude", String(lon));
        url.searchParams.set("distance", String(grid.radiusKm));
        url.searchParams.set("distanceunit", "km");
        url.searchParams.set("maxresults", String(MAX_RESULTS));
        url.searchParams.set("compact", "true");
        url.searchParams.set("verbose", "false");
        url.searchParams.set("statustypeid", "50");

        try {
          const res = await fetch(url.toString(), {
            headers: { "X-API-Key": API_KEY, Accept: "application/json", "User-Agent": "Pumperly/1.0" },
            signal: AbortSignal.timeout(120_000),
          });

          if (!res.ok) {
            console.warn(`[${this.source}] HTTP ${res.status} for tile ${i + 1}/${tiles.length} (${lat},${lon})`);
          } else {
            const pois: OCMPOI[] = await res.json();
            for (const poi of pois) this.parsePOI(poi, stationMap);
          }
        } catch (err) {
          console.warn(`[${this.source}] Error for tile ${i + 1}/${tiles.length} (${lat},${lon}):`, err);
        }

        if (i % 25 === 24) {
          console.log(`[${this.source}] ${this.country}: progress ${i + 1}/${tiles.length} tiles, ${stationMap.size} unique stations`);
        }
        // Small delay between requests to avoid rate limiting
        await new Promise((r) => setTimeout(r, 200));
      }

      console.log(`[${this.source}] ${this.country}: completed ${tiles.length} tiles, ${stationMap.size} unique stations`);
    } else {
      // Single-request fetch for smaller countries
      const url = new URL(BASE_URL);
      url.searchParams.set("output", "json");
      url.searchParams.set("countrycode", this.country);
      url.searchParams.set("maxresults", String(MAX_RESULTS));
      url.searchParams.set("compact", "true");
      url.searchParams.set("verbose", "false");
      url.searchParams.set("statustypeid", "50");

      const res = await fetch(url.toString(), {
        headers: { "X-API-Key": API_KEY, Accept: "application/json", "User-Agent": "Pumperly/1.0" },
        signal: AbortSignal.timeout(120_000),
      });

      if (!res.ok) {
        throw new Error(`OCM HTTP ${res.status}: ${await res.text().catch(() => "")}`);
      }

      const pois: OCMPOI[] = await res.json();
      for (const poi of pois) this.parsePOI(poi, stationMap);

      console.log(`[${this.source}] ${this.country}: ${pois.length} POIs from API → ${stationMap.size} valid stations`);
    }

    // EV chargers don't have fuel prices — return empty prices array
    return { stations: Array.from(stationMap.values()), prices: [] };
  }

  private parsePOI(poi: OCMPOI, stationMap: Map<string, RawStation>): void {
    const addr = poi.AddressInfo;
    if (!addr || !addr.Latitude || !addr.Longitude) return;
    if (addr.Latitude < -90 || addr.Latitude > 90) return;
    if (addr.Longitude < -180 || addr.Longitude > 180) return;

    const externalId = `ocm-${poi.ID}`;
    if (stationMap.has(externalId)) return;

    const brand = poi.OperatorInfo?.Title?.trim() || null;
    const name =
      addr.Title?.trim() ||
      (brand ? `${brand} Charging` : `EV Charger ${poi.ID}`);

    const addressParts = [addr.AddressLine1, addr.Postcode].filter(Boolean);
    const address = addressParts.join(", ") || name;

    stationMap.set(externalId, {
      externalId,
      name,
      brand,
      address,
      city: addr.Town?.trim() || "",
      province: addr.StateOrProvince?.trim() || null,
      latitude: addr.Latitude,
      longitude: addr.Longitude,
      stationType: "ev_charger",
    });
  }
}
