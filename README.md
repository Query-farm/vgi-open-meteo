<p align="center">
  <a href="https://query.farm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/logo/wordmark-dark.svg">
      <img src="https://query.farm/media-kit/logo/wordmark-light.svg" alt="Query.Farm" width="300">
    </picture>
  </a>
</p>

<h1 align="center">Open-Meteo Forecasts, Weather History, Air Quality and Geocoding in DuckDB</h1>

<p align="center">
  <a href="https://github.com/Query-farm/vgi-open-meteo/actions/workflows/ci.yml"><img src="https://github.com/Query-farm/vgi-open-meteo/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Query-farm/vgi-open-meteo/releases/latest"><img src="https://img.shields.io/github/v/release/Query-farm/vgi-open-meteo?sort=semver&color=45632F" alt="Latest release"></a>
  <a href="https://query.farm/products/orchard/connectors/open-meteo/"><img src="https://img.shields.io/badge/docs-Orchard-D9A441" alt="Documentation on Orchard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/shields/vgi-worker.svg" alt="vgi worker: query.farm" height="20"></a>
</p>

<p align="center"><b>vgi-open-meteo</b> · a <a href="https://query.farm/vgi/">VGI</a> worker by <a href="https://query.farm">Query.Farm</a></p>

Query the [Open-Meteo](https://open-meteo.com) weather API family directly from
**DuckDB** as SQL table functions, via the [VGI](https://github.com/Query-farm)
(Vector Gateway Interface) protocol. Forecasts, historical reanalysis, air
quality, marine, flood, climate projections, geocoding, and elevation — plus
inline macros that decode raw weather/wind/AQI/UV codes into human-readable
labels.

<p align="center">
  <a href="https://query.farm/products/orchard/connectors/open-meteo/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/products/orchard/orchard-banner-dark.png">
      <img src="https://query.farm/media-kit/products/orchard/orchard-banner-light.png" alt="Documentation and hosting on Orchard: every function and table with runnable examples; run it yourself or let Query.Farm host it" width="640">
    </picture>
  </a>
</p>

## Quick start

```sql
SET allow_extension_repositories = 'allowed';

CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
    WITH PREFIX 'https://duckdb-extensions.query.farm';

INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'open_meteo' AS open_meteo (
  TYPE vgi,
  LOCATION 'https://open-meteo.vgi.query.farm'
);

-- elevation() echoes the requested coordinate and adds terrain height.
SELECT latitude, longitude FROM open_meteo.main.elevation(52.52, 13.41);

-- geocoding() turns a place name into the coordinate the weather functions
-- want — the starting point for anyone who has a city rather than a
-- latitude.
SELECT name, country_code
FROM open_meteo.main.geocoding('Tokyo', count := 1);

-- Current conditions in Berlin, weather code decoded to text.
SELECT temperature_2m,
  open_meteo.main.weather_code_text(weather_code) AS conditions
FROM open_meteo.main.forecast_current(52.52, 13.41);
```

## Documentation

- **[Orchard: Open-Meteo Forecasts, Weather History, Air Quality and Geocoding](https://query.farm/products/orchard/connectors/open-meteo/)**: every function and table, with examples you can run, and setup for each way to run the worker (release binary, signed Docker image, or your own server).
- [Catalog reference](https://query.farm/products/orchard/connectors/open-meteo/#catalog): the full list of functions and tables with their arguments and columns.
- [Executed notebooks](notebooks/README.md): worked analyses using the published worker.
- [What is VGI?](https://query.farm/vgi/): the protocol that connects workers like this one to DuckDB.

<p align="center">
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="VGI: Vector Gateway Interface" width="160"></a>
</p>

## Development

```sh
make check   # everything CI runs: lint, unit tests, SQL tests, metadata lint
```

## License

MIT, see [LICENSE](LICENSE). Written by [Query.Farm](https://query.farm).

Copyright 2026 Query Farm LLC - https://query.farm

### Discover model selectors

```sql
SELECT model_id, name, notes, is_default, checked_on FROM open_meteo.main.models
WHERE function_name = 'historical_hourly' ORDER BY model_id;
SELECT time, temperature_2m FROM open_meteo.main.historical_hourly(
  52.52, 13.41, '2024-06-01', '2024-06-02', model := 'era5');
```

Filter the lookup by the function you plan to call. `model` takes one id;
`models` takes comma-separated ids. The bundled snapshot follows the provider's
published selectors for forecast/previous-runs, archive, ensemble and climate,
and includes the worker's default aliases. Read `notes`: some listed models are
discontinued or have limited geographic/time coverage. A listed selector does not
guarantee every output variable is available. New upstream values are not blocked.

`source_url`, `source_revision` and `checked_on` identify the snapshot. Refresh it
with `python3 scripts/refresh-models.py <open-meteo-website-commit-SHA>`, then run
`make check`. The previous-runs documentation explicitly shares the forecast
selector list: https://open-meteo.com/en/docs/previous-runs-api.
