// VGI table functions for the Open-Meteo weather API family.
//
// The eleven "block" functions (forecast/historical/air-quality/marine/flood/
// climate × hourly/daily/current) are generated from EndpointConfig records by
// defineWeatherFunction(). Two bespoke functions — geocoding() and elevation()
// — don't follow the block shape and are defined directly.
//
// All of them are **blended row-transform** functions
// (`defineRowTransformFunction`), not plain table functions. That is what makes
// the positional args per-row INPUT COLUMNS rather than bind-time scalars, so a
// single registration serves all three call shapes:
//
//   forecast_hourly(52.52, 13.41)                       -- literal -> 1 input row
//   FROM cities, forecast_hourly(cities.lat, cities.lon) -- streaming
//   FROM cities, LATERAL forecast_hourly(cities.lat, cities.lon)
//
// The last one is the whole point: geocode -> forecast is now one query instead
// of a two-step copy of coordinates. Named args (timezone, forecast_days, units,
// …) stay bind-time scalars on `params.args`; only positional args come off the
// input `batch`.
//
// Two constraints the blended shape imposes, both load-bearing here:
//   1. Map-shaped, NO finalize — DuckDB forbids FinalExecute under correlated
//      LATERAL. Everything must be emitted from process().
//   2. Every turn emits exactly ONE batch, and because these are 1->N (an
//      hourly forecast is many rows per coordinate) every emit MUST carry
//      parentRowsMetadata saying which input row produced each output row.
//      Without it the extension assumes an identity 1->1 map and the outer
//      columns get stamped from the wrong row. The weather functions answer
//      one input batch with SEVERAL replies (continued output): process()
//      emits the first with moreOutputMetadata(true), the client ticks, and
//      resume() emits the next — each reply's parent rows index that same
//      input batch, and the state between replies is a plan of inputs and
//      positions (multi-location.ts), never buffered rows.

// Value imports come from `vgi/worker-cf` (the workerd-safe facade) so the
// Cloudflare bundle doesn't pull in the Node-only stdio Worker via the package
// root. `ArgumentConstraints` is type-only (erased at build) so it's fine from
// the root.
import {
  batchFromColumns,
  cacheControlMetadata,
  constraintSpecFields,
  defineRowTransformFunction,
  float64,
  int64,
  moreOutputMetadata,
  parentRowsMetadata,
  utf8,
  type RowTransformProcessParams,
  type VgiBatch,
  type VgiDataType,
  type VgiFunction,
  type VgiSchema,
} from "vgi/worker-cf";
import type { ArgumentConstraints } from "vgi";
import type { OutputCollector } from "vgi-rpc";

import { COMPOSED_EXAMPLES_BY_FUNCTION } from "./composed-examples.js";
import { ENDPOINTS, type EndpointConfig, type WeatherVar } from "./endpoints.js";
import { blockSchema, ELEVATION_SCHEMA, GEOCODING_SCHEMA, resultColumnsSchema } from "./schemas.js";

// Catalog-qualified name for example SQL. VGI example rules (and DuckDB itself,
// once the catalog is ATTACHed under a non-default alias) require references to
// be catalog.schema.function, so every generated example is qualified. Must
// match CATALOG_NAME / defaultSchema in catalog.ts.
const QUALIFY = (name: string): string => `open_meteo.main.${name}`;

// WGS84 coordinate bounds, declared as machine-readable constraints so agents
// discover valid inputs via vgi_function_arguments() (and bad literals fail bind).
const LATITUDE_CONSTRAINT: ArgumentConstraints = { ge: -90, le: 90 };
const LONGITUDE_CONSTRAINT: ArgumentConstraints = { ge: -180, le: 180 };
import { parseBlock } from "./weather.js";
import { omGet, omGetWithMetadata, type OmQuery } from "./open-meteo.js";
import { contextFields, modelSelection, responseContext } from "./provenance.js";
import { apiKeyFromParams } from "./attach-options.js";
import {
  callWeight,
  emptyPlan,
  type LocationInput,
  planCall,
  rangeDays,
  REQUESTS_PER_REPLY,
  requestRange,
  rowsOfLocation,
  splitLocations,
  type WeatherPlan,
} from "./multi-location.js";
import {
  ELEVATION_SEMANTIC_TAGS,
  GEOCODING_SEMANTIC_TAGS,
  weatherSemanticTags,
} from "./semantic.js";

// ============================================================================
// Blended-function helpers
// ============================================================================

/**
 * How many upstream geocoding calls a single call may have in flight.
 *
 * Geocoding is one point query per name. Unbounded `Promise.all` over a
 * 2048-row chunk would open all of them at once and get us rate-limited (and
 * on workerd, exceed the per-request subrequest ceiling). It is also
 * GEOCODING_ROWS_PER_CALL, so every call is one concurrent wave.
 */
const MAX_UPSTREAM_CONCURRENCY = 8;

/**
 * `inputRowsPerCall` for the weather block functions: the most input rows
 * (after the client's dedup) one call receives. It bounds the call's plan —
 * the continuation state, which over HTTP rides every turn's state token
 * (~40 bytes per location) — and the batch a LIMIT can't interrupt. The call
 * itself is answered in replies of REQUESTS_PER_REPLY multi-location requests.
 */
const WEATHER_ROWS_PER_CALL = 256;

/**
 * `inputRowsPerCall` for `geocoding`: one call is exactly one concurrent wave
 * of searches, answered in one reply. It does NOT continue, deliberately: the
 * extension stores no per-value cache entries for a call whose output
 * continued, and the per-value memo is the point of geocoding's cache. Calls
 * of 8 also mean per-value entries are stored every 8 names, so a query that
 * fails part-way (a 429 on the 600/minute tier) keeps what it already paid
 * for, and each turn makes at most 8 subrequests on Cloudflare.
 */
const GEOCODING_ROWS_PER_CALL = MAX_UPSTREAM_CONCURRENCY;

/** Map with bounded concurrency, preserving input order in the result. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(runners);
  return out;
}

/**
 * Re-attach defaults and `ge`/`le`/`choices`/`pattern` metadata to a blended
 * function's arguments.
 *
 * `RowTransformConfig` has no `argConstraints` field (unlike `TableFunctionConfig`),
 * but the constraints live on the ArgumentSpec, which is reachable on the built
 * function — so encode them the same way the table-function path does. Without
 * this the port would silently drop defaults, bounds, and choice lists from
 * `vgi_function_arguments()`, which is where the semantic compiler resolves
 * optional parameters and agents discover valid inputs.
 */
function withArgConstraints(
  fn: VgiFunction,
  constraints: Record<string, ArgumentConstraints>,
  defaults: Record<string, unknown> = {},
): VgiFunction {
  for (const spec of fn.argumentSpecs ?? []) {
    const c = constraints[spec.name];
    if (c) Object.assign(spec, constraintSpecFields(c));
    const defaultValue = defaults[spec.name];
    if (defaultValue !== undefined) {
      spec.defaultJson = JSON.stringify(
        typeof defaultValue === "bigint" ? Number(defaultValue) : defaultValue,
      );
    }
  }
  return fn;
}

/**
 * Encode `examples` as the `vgi.example_queries` tag.
 *
 * The SDK's `examples` reach DuckDB through `duckdb_functions().examples`,
 * which carries the SQL and drops the description on the way. Discovery tools
 * read descriptions from this tag instead (vgi-lint VGI515), and merge the two
 * carriers by normalised SQL — so emitting both surfaces each query once, with
 * its description intact.
 */
function exampleQueriesTag(examples: { sql: string; description: string }[]): string {
  return JSON.stringify(examples.map((e) => ({ description: e.description, sql: e.sql })));
}

/** Read a column's value at `row`, normalised to `null` when absent. */
function cell(batch: VgiBatch, name: string, row: number): unknown {
  const v = batch.getChild(name)?.get(row);
  return v === undefined ? null : v;
}

/** Append every value of `src` onto `dst` (avoids the spread arg-count limit). */
function appendAll(dst: any[], src: any[]): void {
  for (let i = 0; i < src.length; i++) dst.push(src[i]);
}

// ============================================================================
// Block-function generator
// ============================================================================

/** Build the args / namedArgs / argDefaults / argDocs / argConstraints maps for an endpoint. */
function buildArgSpec(config: EndpointConfig): {
  args: Record<string, VgiDataType>;
  namedArgs: Record<string, VgiDataType>;
  argDefaults: Record<string, any>;
  argDocs: Record<string, string>;
  argConstraints: Record<string, ArgumentConstraints>;
} {
  // `args` are POSITIONAL, and on a blended function that means they are the
  // per-row input columns — latitude/longitude, plus start_date/end_date for
  // the archive/climate endpoints that require a range. They are read off the
  // batch in process(), never from params.args.
  //
  // `namedArgs` are the bind-time scalars that keep their defaults and apply to
  // every row of the batch alike, e.g.
  // forecast_hourly(52.52, 13.41, timezone := 'auto').
  const args: Record<string, VgiDataType> = {
    latitude: float64(),
    longitude: float64(),
  };
  const namedArgs: Record<string, VgiDataType> = {};
  // NB: keep the word "decimal" out of arg docs — VGI313 reads it as the DECIMAL
  // data type. The type is exposed separately; docs describe meaning only.
  const argDocs: Record<string, string> = {
    latitude: "Latitude in degrees north (WGS84).",
    longitude: "Longitude in degrees east (WGS84).",
  };
  const argDefaults: Record<string, any> = {};
  const argConstraints: Record<string, ArgumentConstraints> = {
    latitude: LATITUDE_CONSTRAINT,
    longitude: LONGITUDE_CONSTRAINT,
  };

  if (config.args.dateRange) {
    args.start_date = utf8();
    args.end_date = utf8();
    argDocs.start_date = "Start date, yyyy-mm-dd (inclusive).";
    argDocs.end_date = "End date, yyyy-mm-dd (inclusive).";
    argConstraints.start_date = { pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
    argConstraints.end_date = { pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
  }
  if (config.args.forecastDays) {
    namedArgs.forecast_days = int64();
    namedArgs.past_days = int64();
    argDefaults.forecast_days = BigInt(config.defaultForecastDays ?? 7);
    argDefaults.past_days = 0n;
    argDocs.forecast_days = "Number of forecast days to return.";
    argDocs.past_days = "Number of past days to include.";
    argConstraints.forecast_days = { ge: 0 };
    argConstraints.past_days = { ge: 0 };
  }
  if (config.args.timezone) {
    namedArgs.timezone = utf8();
    argDefaults.timezone = config.block === "daily" ? "auto" : "GMT";
    argDocs.timezone =
      "IANA timezone or 'auto'. Daily intervals use the provider's fixed UTC offset for this zone; DST transitions within a response are not applied. Time columns are always emitted as UTC. " +
      "'auto' resolves from each row's own coordinates, so under a LATERAL join every location gets its local zone. " +
      "Daily functions default to 'auto'; other functions default to GMT. " +
      "The value must be a constant — a named argument cannot read a column.";
  }
  if (config.args.units) {
    namedArgs.temperature_unit = utf8();
    namedArgs.wind_speed_unit = utf8();
    namedArgs.precipitation_unit = utf8();
    argDefaults.temperature_unit = "celsius";
    argDefaults.wind_speed_unit = "kmh";
    argDefaults.precipitation_unit = "mm";
    argDocs.temperature_unit = "Temperature unit for the response.";
    argDocs.wind_speed_unit = "Wind-speed unit for the response.";
    argDocs.precipitation_unit = "Precipitation unit for the response.";
    argConstraints.temperature_unit = { choices: ["celsius", "fahrenheit"] };
    argConstraints.wind_speed_unit = { choices: ["kmh", "ms", "mph", "kn"] };
    argConstraints.precipitation_unit = { choices: ["mm", "inch"] };
  }
  if (config.args.model) {
    namedArgs.model = utf8();
    argDefaults.model = "best_match";
    argDocs.model = `One Open-Meteo model selector (default best_match). Discover model_id in open_meteo.main.models WHERE function_name = '${config.name}'. ` +
      (config.args.dateRange ? "Use era5 for a consistent historical reanalysis product. " : "For example, gfs_global selects the GFS product. ") +
      "This records a requested selection, not the resolved source or model run of every variable. Comma-separated lists are not supported.";
    argConstraints.model = { pattern: "^[A-Za-z0-9_]+$" };
  }
  if (config.args.models) {
    namedArgs.models = utf8();
    argDefaults.models = config.defaultModels ?? "";
    argDocs.models = `Comma-separated model ids (empty = Open-Meteo default). Discover model_id in open_meteo.main.models WHERE function_name = '${config.name}'. See notes and checked_on: this is a documented snapshot, not a live availability guarantee.`;
  }
  return { args, namedArgs, argDefaults, argDocs, argConstraints };
}

/** The vgi.* documentation tags for a generated block function. */
function blockFunctionTags(
  config: EndpointConfig,
  outputSchema: ReturnType<typeof blockSchema>,
): Record<string, string> {
  const rowPhrase =
    config.block === "current"
      ? "returns a single row with the most recent values"
      : config.block === "daily"
        ? "returns one row per day"
        : "returns one row per hour";

  const extras: string[] = [];
  if (config.args.dateRange) extras.push("a start_date/end_date range is required (yyyy-mm-dd)");
  if (config.args.forecastDays) extras.push("the window is set with forecast_days / past_days");
  extras.push(
    config.args.units
      ? "each weather column is the Open-Meteo variable of that name, in the unit chosen by temperature_unit / wind_speed_unit / precipitation_unit (provider defaults otherwise)"
      : "each weather column is the Open-Meteo variable of that name, in the API's default unit",
  );
  if (config.args.model) extras.push("select one model with model; model_selection records that request, while retrieved_at records response retrieval, not forecast issuance");
  if (config.args.models) extras.push("specific models can be selected with the models argument");
  if (config.args.timezone) {
    extras.push(
      config.block === "current"
        ? "timezone changes response context; weather instants remain UTC"
        : "timezone only shifts where the window starts and how daily buckets are aligned — instants stay UTC; " +
          "use timezone := 'auto' to resolve the zone from each row's coordinates; the provider holds one UTC offset across a response",
    );
  }
  const extraNote = extras.length ? ` Notes: ${extras.join("; ")}.` : "";

  const cols = config.variables.slice(0, 3).map((v) => `\`${v.name}\``).join(", ");
  const hasWeatherCode = config.variables.some((v) => v.name === "weather_code");
  const decodeNote = hasWeatherCode
    ? " Decode the `weather_code` column with the `weather_code_text` / `weather_code_emoji` macros."
    : "";

  const docLlm =
    `Point weather query returning ${config.block} values from the Open-Meteo API. ` +
    `${config.description} Supply latitude and longitude in WGS84 degrees; it ${rowPhrase}, ` +
    `with the \`time\` column always emitted in UTC.${extraNote} ` +
    `Starting from a place name instead of a coordinate? Both positional arguments accept column ` +
    `references, so feed them the \`latitude\`/\`longitude\` of a \`geocoding(...)\` match in the ` +
    `same query — the example queries show that form.`;

  const docMd = [
    `## ${config.name}`,
    "",
    config.description,
    "",
    `Pass \`latitude\` and \`longitude\` in WGS84 degrees. The function ${rowPhrase}; ` +
      `every timestamp is emitted in UTC.${extraNote}`,
    "",
    `If you have a place name rather than a coordinate, resolve it with \`geocoding(...)\` and join ` +
      `its \`latitude\`/\`longitude\` straight in — the positional arguments take column references, ` +
      `so name → weather stays one query.`,
    "",
    `Returned columns are \`time\`${config.block === "daily" ? " and the calendar `date`" : ""} plus ${cols} and more — see the result schema for the ` +
      `full set with types.${decodeNote} Runnable queries live in this function's example ` +
      `queries rather than inline here.`,
  ].join("\n");

  return {
    "vgi.doc_llm": docLlm,
    "vgi.doc_md": docMd,
    "vgi.result_columns_schema": resultColumnsSchema(outputSchema),
    "vgi.category": config.category,
    ...weatherSemanticTags(config.name),
  };
}

// TODO(result-cache): the weather functions deliberately advertise no
// `vgi.cache.*` yet. A relative `ttl` is the wrong instrument for them: it is
// anchored to receipt, while the data turns over at model-issuance boundaries,
// so a window fetched just before a run lands serves a superseded forecast for
// its whole duration. Doing this properly means an absolute `expires` derived
// from each host's `/data/<model>/static/meta.json`
// (`last_run_availability_time + update_interval_seconds`, plus ~10min for
// Open-Meteo's eventual consistency), clamped for runs that are already overdue
// and for decommissioned models whose metadata has gone stale. `geocoding` has
// no such schedule, which is why it can opt in today — see GEOCODING_CACHE.
function defineWeatherFunction(config: EndpointConfig): VgiFunction {
  const outputSchema = blockSchema(config);
  const isCurrent = config.block === "current";
  // Projection pushdown: params.outputSchema holds only the columns the query
  // selects, so each call requests just those variables. That keeps a
  // 70-column function as cheap as a 3-column one: Open-Meteo bills
  // max(1, variables/10) calls per location, and a response's size scales with
  // its variables. SELECT * still requests all of them.
  const selection = (params: { outputSchema: VgiSchema }): { request: string[]; parse: WeatherVar[] } => {
    const projected = new Set(params.outputSchema.fields.map((f) => f.name));
    const parse = config.variables.filter((v) => projected.has(v.name));
    // The ensemble endpoint is asked for a base variable and answers with its
    // control and member columns, so map projected columns back to their base.
    const request = config.requestVariables
      ? config.requestVariables.filter((base) =>
          parse.some((v) => v.name === base || v.name.startsWith(`${base}_member`)))
      : parse.map((v) => v.name);
    // A query that projects no variable (only `time`, or count(*)) still needs
    // one requested, or the response has no block and therefore no rows.
    if (request.length === 0) request.push(config.requestVariables?.[0] ?? config.variables[0]!.name);
    return { request, parse };
  };
  const { args, namedArgs, argDefaults, argDocs, argConstraints } = buildArgSpec(config);
  const qname = QUALIFY(config.name);

  // Build runnable, varied examples tailored to the endpoint's arguments —
  // these are what `duckdb_functions().examples` surfaces to SQL explorers.
  // References are catalog-qualified so they bind regardless of ATTACH alias.
  const base = config.description.replace(/\.$/, "");
  // start_date/end_date are REQUIRED positional args for the archive/climate
  // endpoints, so every example for those must supply them.
  const reqPos = config.args.dateRange ? ", '2024-06-01', '2024-06-07'" : "";
  // Project a few representative columns instead of `SELECT *`, so each example
  // teaches which columns matter (and isn't a low-effort star dump). `current`
  // is a single row; daily examples use local dates and other steps use UTC.
  const timeColumn = config.block === "daily" ? "date" : "time";
  const preview = [timeColumn, ...config.variables.slice(0, 2).map((v) => v.name)].join(", ");
  const order = isCurrent ? "" : ` ORDER BY ${timeColumn}`;
  const examples: { sql: string; description: string }[] = [
    {
      sql: `SELECT ${preview} FROM ${qname}(52.52, 13.41${reqPos})${order}`,
      description: config.args.dateRange
        ? `${base} over an explicit date range (Berlin).`
        : `${base} (Berlin).`,
    },
  ];
  // Composed examples (this function joined to another of the catalog's) go
  // right after the basic call, inside the first five examples the vgi-lint
  // agent simulator shows per object.
  examples.push(...(COMPOSED_EXAMPLES_BY_FUNCTION[config.name] ?? []));
  if (config.args.forecastDays) {
    const tz = config.args.timezone ? ", timezone := 'auto'" : "";
    examples.push({
      sql: `SELECT ${preview} FROM ${qname}(52.52, 13.41, forecast_days := 3${tz})${order}`,
      description: config.args.timezone
        ? "Next 3 days, daily buckets in the location's local time zone."
        : "Next 3 days.",
    });
    examples.push({
      sql: `SELECT ${preview} FROM ${qname}(52.52, 13.41, past_days := 7, forecast_days := 0)${order}`,
      description: "The past 7 days instead of the forecast window.",
    });
  }
  if (config.args.units) {
    examples.push({
      sql: `SELECT ${preview} FROM ${qname}(52.52, 13.41${reqPos}, temperature_unit := 'fahrenheit', wind_speed_unit := 'mph')${order}`,
      description: "Imperial units (°F, mph).",
    });
  }
  if (config.args.model) {
    const model = config.args.dateRange ? "era5" : "gfs_global";
    examples.push({
      sql: `SELECT ${preview}, model_selection, grid_latitude, grid_longitude, retrieved_at FROM ${qname}(52.52, 13.41${reqPos}, model := '${model}')${order}`,
      description: "Select a model explicitly and inspect the response provenance. Retrieval time does not identify the forecast run.",
    });
  }
  if (config.args.models && config.defaultModels) {
    // Climate is the only models-taking endpoint with required dates, and its
    // interesting window is a projected year rather than the shared `reqPos`
    // range; everything else (the ensembles) takes no dates at all, so it must
    // NOT inherit climate's — and must name a model its own host serves.
    const modelsDemo = config.args.dateRange
      ? {
          positional: ", '2040-01-01', '2040-12-31'",
          models: "MRI_AGCM3_2_S,EC_Earth3P_HR",
          description: "Pick specific downscaled climate models.",
        }
      : {
          positional: "",
          models: config.defaultModels,
          description: "Pick a specific weather model rather than the default blend.",
        };
    examples.push({
      sql: `SELECT ${preview} FROM ${qname}(52.52, 13.41${modelsDemo.positional}, models := '${modelsDemo.models}')${order}`,
      description: modelsDemo.description,
    });
  }
  // The blended payoff: coordinates can come from a column, so many locations
  // are one correlated join instead of a UNION ALL per site.
  const latPreview = [`w.${timeColumn}`, ...config.variables.slice(0, 1).map((v) => `w.${v.name}`)].join(", ");
  examples.push({
    sql:
      `SELECT c.city, ${latPreview} FROM (VALUES ('Berlin', 52.52, 13.41), ('Tokyo', 35.69, 139.69)) AS c(city, lat, lon), ` +
      `LATERAL ${qname}(c.lat, c.lon${reqPos}) AS w`,
    description: "Many locations in one query — coordinates supplied by a column.",
  });

  // ...and the shape a human actually reaches for: name the place, let
  // geocoding() resolve the coordinate. Every example above hardcodes a
  // latitude/longitude, which almost nobody has to hand; these two show the
  // bridge, first for one place and then for a column of them. Both sides take
  // column references, so it stays a single query.
  const [place1, place2] = config.examplePlaces ?? ["Berlin", "Tokyo"];
  const geocode = QUALIFY("geocoding");
  const orderW = isCurrent ? "" : ` ORDER BY w.${timeColumn}`;
  examples.push({
    sql:
      `SELECT g.name, ${latPreview} FROM ${geocode}('${place1}', count := 1) AS g, ` +
      `LATERAL ${qname}(g.latitude, g.longitude${reqPos}) AS w${orderW}`,
    description: `${base}, starting from the place name '${place1}' instead of a coordinate.`,
  });
  examples.push({
    sql:
      `SELECT p.city, ${latPreview} FROM (VALUES ('${place1}'), ('${place2}')) AS p(city), ` +
      `LATERAL ${geocode}(p.city, count := 1) AS g, ` +
      `LATERAL ${qname}(g.latitude, g.longitude${reqPos}) AS w`,
    description: "A column of place names geocoded and queried in one pass.",
  });
  // Per-location local time needs no per-row argument: Open-Meteo resolves a
  // constant 'auto' per location, even within one multi-location request, so
  // every row gets its own coordinates' zone. (A named arg can't read a column anyway — DuckDB binds it as
  // a constant.) Pointless for `current`, which has no window or buckets.
  if (config.args.timezone && !isCurrent) {
    examples.push({
      sql:
        `SELECT p.city, ${latPreview} FROM (VALUES ('${place1}'), ('${place2}')) AS p(city), ` +
        `LATERAL ${geocode}(p.city, count := 1) AS g, ` +
        `LATERAL ${qname}(g.latitude, g.longitude${reqPos}, timezone := 'auto') AS w ORDER BY p.city, w.${timeColumn}`,
      description:
        config.block === "daily"
          ? "Several places, each bucketed in its own local day: 'auto' resolves the zone from each row's coordinates."
          : "Several places, each window starting at its own local midnight: 'auto' resolves the zone per row.",
    });
  }

  /** The query every request of a call shares: everything but the locations. */
  const baseQuery = (params: RowTransformProcessParams<Record<string, any>>, selectedModel: string): OmQuery => {
    const q: OmQuery = { timeformat: "unixtime", [config.block]: selection(params).request.join(",") };
    if (config.args.timezone) q.timezone = (params.args.timezone as string) || "GMT";
    if (config.args.units) {
      q.temperature_unit = params.args.temperature_unit;
      q.wind_speed_unit = params.args.wind_speed_unit;
      q.precipitation_unit = params.args.precipitation_unit;
    }
    if (config.args.forecastDays) {
      q.forecast_days = Number(params.args.forecast_days);
      q.past_days = Number(params.args.past_days);
    }
    if (config.args.models && params.args.models) {
      q.models = params.args.models as string;
    }
    if (config.args.model) q.models = selectedModel;
    return q;
  };

  /** Weighted API calls one location costs (see callWeight). */
  const locationWeight = (params: RowTransformProcessParams<Record<string, any>>) => {
    const variableCount = selection(params).request.length;
    return (loc: LocationInput): number => {
      const days = config.args.dateRange
        ? rangeDays(loc.start, loc.end)
        : config.args.forecastDays
          ? Math.max(1, Number(params.args.forecast_days) + Number(params.args.past_days))
          : 1;
      return callWeight(variableCount, days);
    };
  };

  /**
   * Send the plan's next REQUESTS_PER_REPLY multi-location requests
   * concurrently and emit their rows as ONE reply, saying "more" while
   * requests remain. Each location's block is repeated for every input row it
   * serves (duplicate coordinates), with that row as its parent.
   */
  const emitNextReply = async (
    params: RowTransformProcessParams<Record<string, any>>,
    plan: WeatherPlan,
    out: OutputCollector,
  ): Promise<void> => {
    const apikey = apiKeyFromParams(params);
    const selectedModel = config.args.model ? modelSelection(params.args.model) : "provider_default";
    const base = baseQuery(params, selectedModel);
    const variables = selection(params).parse;

    const requests: number[] = [];
    while (requests.length < REQUESTS_PER_REPLY && plan.next < plan.requestEnd.length) requests.push(plan.next++);

    const responses = await mapLimit(requests, REQUESTS_PER_REPLY, async (r) => {
      const [from, to] = requestRange(plan, r);
      const q: OmQuery = {
        ...base,
        latitude: plan.lat.slice(from, to).join(","),
        longitude: plan.lon.slice(from, to).join(","),
      };
      if (config.args.dateRange) {
        // Per-location lists, the same length as the coordinates.
        q.start_date = plan.start.slice(from, to).join(",");
        q.end_date = plan.end.slice(from, to).join(",");
      }
      const resp = await omGetWithMetadata(config.host, config.path, q, { apikey, ttlMs: config.cacheTtlMs });
      return { from, resp, locations: splitLocations(resp.data, to - from) };
    });

    const cols: Record<string, any[]> = { time: [] };
    if (config.block === "daily") cols.date = [];
    for (const v of variables) cols[v.name] = [];
    for (const f of contextFields(config.name)) cols[f.name] = [];
    const parentRows: number[] = [];

    for (const { from, resp, locations } of responses) {
      for (let j = 0; j < locations.length; j++) {
        const data = locations[j];
        const block = parseBlock(data?.[config.block], variables, isCurrent,
          config.block === "daily" ? (data?.utc_offset_seconds ?? NaN) : undefined);
        const context = responseContext(config, { data, retrievedAt: resp.retrievedAt }, selectedModel, block.time);
        for (const row of rowsOfLocation(plan, from + j)) {
          appendAll(cols.time, block.time);
          if (config.block === "daily") appendAll(cols.date, block.date);
          for (const v of variables) appendAll(cols[v.name], block[v.name]);
          for (const [name, values] of Object.entries(context)) appendAll(cols[name], values);
          for (let k = 0; k < block.time.length; k++) parentRows.push(row);
        }
      }
    }

    out.emit(
      batchFromColumns(cols, params.outputSchema),
      moreOutputMetadata(plan.next < plan.requestEnd.length, parentRowsMetadata(parentRows, parentRows.length)),
    );
  };

  const fn = defineRowTransformFunction<Record<string, any>, WeatherPlan>({
    name: config.name,
    description: config.description,
    args,
    namedArgs,
    argDefaults,
    argDocs,
    projectionPushdown: true,
    categories: config.categories,
    tags: {
      ...blockFunctionTags(config, outputSchema),
      "vgi.example_queries": exampleQueriesTag(examples),
    },
    // Bounds the call's plan (the state token over HTTP) and its replies.
    inputRowsPerCall: WEATHER_ROWS_PER_CALL,
    onBind: () => ({ outputSchema }),
    initialState: emptyPlan,
    process: async (params, batch, out, plan) => {
      // Validate the model up front, so a bad selector fails before any fetch.
      if (config.args.model) modelSelection(params.args.model);

      // Rows whose coordinates (or required dates) are NULL are dropped rather
      // than sent — a 1->0 fan-out, which the provenance array expresses
      // naturally by simply never naming them.
      const inputs: (LocationInput | null)[] = [];
      for (let row = 0; row < batch.numRows; row++) {
        const lat = cell(batch, "latitude", row);
        const lon = cell(batch, "longitude", row);
        let start = "";
        let end = "";
        if (config.args.dateRange) {
          const s = cell(batch, "start_date", row);
          const e = cell(batch, "end_date", row);
          if (s !== null && e !== null) {
            start = String(s);
            end = String(e);
          } else {
            inputs.push(null);
            continue;
          }
        }
        inputs.push(lat === null || lon === null ? null : { lat: Number(lat), lon: Number(lon), start, end });
      }
      planCall(plan, inputs, locationWeight(params));
      await emitNextReply(params, plan, out);
    },
    resume: (params, plan, out) => emitNextReply(params, plan, out),
    examples,
  });
  return withArgConstraints(fn, argConstraints, argDefaults);
}

const blockFunctions: VgiFunction[] = ENDPOINTS.map(defineWeatherFunction);

// ============================================================================
// geocoding — place name → coordinates (the bridge to the forecast functions)
// ============================================================================

interface GeocodingArgs {
  name: string;
  count: bigint;
  language: string;
  country_code: string;
}

const GEOCODING_EXAMPLES = [
    {
      sql: "SELECT name, latitude, longitude, country FROM open_meteo.main.geocoding('Berlin')",
      description: "Find places named Berlin.",
    },
    {
      sql: "SELECT name, latitude, longitude, country FROM open_meteo.main.geocoding('Springfield', count := 20)",
      description: "Up to 20 matches (coordinates feed the forecast_* functions).",
    },
    {
      sql: "SELECT name, latitude, longitude FROM open_meteo.main.geocoding('München', language := 'de', country_code := 'DE')",
      description: "Localized search restricted to one country.",
    },
    {
      sql:
        "SELECT p.city, g.name, g.latitude, g.longitude FROM (VALUES ('Berlin'), ('Tokyo')) AS p(city), " +
        "LATERAL open_meteo.main.geocoding(p.city, count := 1) AS g",
      description: "Resolve a whole column of place names in one correlated join.",
    },
    {
      sql:
        "SELECT g.name, w.temperature_2m, open_meteo.main.weather_code_text(w.weather_code) AS conditions " +
        "FROM open_meteo.main.geocoding('Reykjavík', count := 1) AS g, " +
        "LATERAL open_meteo.main.forecast_current(g.latitude, g.longitude) AS w",
      description: "The bridge itself: a place name straight through to current weather.",
    },
    {
      sql:
        "SELECT p.city, w.temperature_2m FROM (VALUES ('Berlin'), ('Tokyo')) AS p(city), " +
        "LATERAL open_meteo.main.geocoding(p.city, count := 1) AS g, " +
        "LATERAL open_meteo.main.forecast_current(g.latitude, g.longitude) AS w",
      description: "A column of place names joined through to current weather in one query.",
    },
];

/**
 * Result-cache advertisement for `geocoding` (`vgi.cache.*`).
 *
 * Unlike every weather endpoint, geocoding has no model-run schedule to align
 * to — GeoNames is a static place database, which is exactly why its host
 * serves no `/data/<model>/static/meta.json` the way the forecast hosts do. So
 * a plain relative `ttl` is the right instrument here: there is no issuance
 * boundary that a fetch-anchored window could drift past and serve a superseded
 * run. (For the forecast functions it is the wrong instrument, which is why
 * they still advertise nothing — see the TODO on defineWeatherFunction.)
 *
 * `perValue` memoizes each distinct input name, which is the whole point for
 * the geocode->forecast bridge: a LATERAL over a city table calls this once per
 * row, against an API whose free tier allows 600 calls/minute. The framework
 * only populates that tier when the function opts in, because a per-value serve
 * costs a probe + decode + assembly and only pays back when calling the worker
 * is more expensive — a rate-limited network round-trip clears that bar easily.
 *
 * The memo key is not just the name: the extension folds the bind arguments
 * (`count` / `language` / `country_code`) and the attach options into the
 * static key, so a `count := 1` memo can never serve a `count := 5` call, nor a
 * free-tier memo serve an apikey'd one.
 *
 * `staleIfError` is deliberately generous — a month-old coordinate for Berlin
 * is a far better answer than a failed query when we get rate-limited.
 */
const GEOCODING_CACHE = {
  ttl: 7 * 24 * 60 * 60,
  perValue: true,
  staleIfError: 30 * 24 * 60 * 60,
};

const GEOCODING_DEFAULTS = { count: 10n, language: "en", country_code: "" };

const geocodingBase = defineRowTransformFunction<GeocodingArgs>({
  name: "geocoding",
  description: "Search places by name and return their coordinates (Open-Meteo geocoding).",
  // `name` is the per-row input column, so LATERAL geocoding(t.city) resolves a
  // whole table of place names in one query.
  args: { name: utf8() },
  namedArgs: {
    count: int64(),
    language: utf8(),
    country_code: utf8(),
  },
  argDefaults: GEOCODING_DEFAULTS,
  argDocs: {
    name: "Place name to search for (>= 2 characters).",
    count: "Maximum number of results (1-100).",
    language: "Result language (e.g. en, de, fr).",
    country_code: "ISO-3166-1 alpha2 filter (empty = any country).",
  },
  projectionPushdown: true,
  filterPushdown: true,
  autoApplyFilters: true,
  inputRowsPerCall: GEOCODING_ROWS_PER_CALL,
  categories: ["weather", "geocoding", "reference"],
  tags: {
    "vgi.example_queries": exampleQueriesTag(GEOCODING_EXAMPLES),
    "vgi.category": "geocoding",
    "vgi.doc_llm":
      "Forward geocoding: search Open-Meteo's place-name database and get coordinates back. " +
      "Use it to turn a name like 'Berlin' into the latitude/longitude the forecast_* and marine/air-quality " +
      "functions need — the bridge from human place names to the coordinate-based weather functions. " +
      "Returns up to `count` candidate places (with country, admin regions, timezone, elevation and population) " +
      "ordered by relevance.",
    "vgi.doc_md": [
      "## geocoding",
      "",
      "Search places by name and return their coordinates and metadata (country, administrative regions, timezone, elevation, population).",
      "",
      "This is the name → coordinate bridge for the rest of the catalog: read the `latitude`/`longitude` of a match, then feed them to a `forecast_*`, `marine_*`, `air_quality_*` or `elevation` function. Both sides take column references, so the bridge is one correlated join rather than two steps — the last example query joins a column of place names straight through to current weather.",
      "",
      "Key columns are `name`, `latitude`, `longitude`, `country` and the `admin1`–`admin4` regions; see the result schema for the full set. Runnable queries are in this function's example queries.",
    ].join("\n"),
    "vgi.result_columns_schema": resultColumnsSchema(GEOCODING_SCHEMA),
    ...GEOCODING_SEMANTIC_TAGS,
  },
  onBind: () => ({ outputSchema: GEOCODING_SCHEMA }),
  process: async (params, batch, out) => {
    const apikey = apiKeyFromParams(params);

    // One search per input name. A blank/NULL name is dropped rather than sent
    // (the API requires >= 2 characters), which is a 1->0 for that row.
    const pending: { row: number; name: string }[] = [];
    for (let row = 0; row < batch.numRows; row++) {
      const name = cell(batch, "name", row);
      if (name === null) continue;
      const text = String(name);
      if (text.length === 0) continue;
      pending.push({ row, name: text });
    }

    const responses = await mapLimit(pending, MAX_UPSTREAM_CONCURRENCY, (p) =>
      omGet(
        "geocoding-api.open-meteo.com",
        "/v1/search",
        {
          name: p.name,
          count: Number(params.args.count),
          language: params.args.language || "en",
          countryCode: params.args.country_code || undefined,
          format: "json",
        },
        { apikey, ttlMs: 24 * 60 * 60 * 1000 },
      ),
    );

    const cols: Record<string, any[]> = {
      id: [], name: [], latitude: [], longitude: [], elevation: [],
      feature_code: [], country_code: [], country: [],
      admin1: [], admin2: [], admin3: [], admin4: [],
      timezone: [], population: [], postcodes: [],
    };
    const parentRows: number[] = [];

    for (let i = 0; i < pending.length; i++) {
      const results: any[] = Array.isArray(responses[i]?.results) ? responses[i].results : [];
      for (const r of results) {
        cols.id.push(r.id != null ? BigInt(r.id) : null);
        cols.name.push(String(r.name ?? ""));
        cols.latitude.push(Number(r.latitude ?? 0));
        cols.longitude.push(Number(r.longitude ?? 0));
        cols.elevation.push(r.elevation != null ? Number(r.elevation) : null);
        cols.feature_code.push(String(r.feature_code ?? ""));
        cols.country_code.push(String(r.country_code ?? ""));
        cols.country.push(String(r.country ?? ""));
        cols.admin1.push(String(r.admin1 ?? ""));
        cols.admin2.push(String(r.admin2 ?? ""));
        cols.admin3.push(String(r.admin3 ?? ""));
        cols.admin4.push(String(r.admin4 ?? ""));
        cols.timezone.push(String(r.timezone ?? ""));
        cols.population.push(r.population != null ? BigInt(r.population) : null);
        cols.postcodes.push(Array.isArray(r.postcodes) ? r.postcodes.map(String) : null);
        parentRows.push(pending[i].row);
      }
    }

    // Cache keys are merged over the provenance map rather than replacing it —
    // the extension latches the advertisement from an exchange's FIRST output,
    // so emitting it on every batch is both harmless and the robust choice.
    out.emit(
      batchFromColumns(cols, params.outputSchema),
      cacheControlMetadata(GEOCODING_CACHE, parentRowsMetadata(parentRows, parentRows.length)),
    );
  },
  examples: GEOCODING_EXAMPLES,
});

const geocoding = withArgConstraints(
  geocodingBase,
  {
    count: { ge: 1, le: 100 },
    // empty (= any country) or a 2-letter ISO-3166-1 alpha2 code
    country_code: { pattern: "^([A-Za-z]{2})?$" },
  },
  GEOCODING_DEFAULTS,
);

// ============================================================================
// elevation — terrain elevation for a coordinate
// ============================================================================

interface ElevationArgs {
  latitude: number;
  longitude: number;
}

/** Coordinates per /v1/elevation call. The endpoint takes comma-separated
 *  lists and answers with one elevation per point; 100 is its documented cap.
 *  One call serves 100 input rows instead of 100 calls; it is also the
 *  function's inputRowsPerCall, so one worker call is one upstream request. */
const ELEVATION_BATCH = 100;

const ELEVATION_EXAMPLES = [
    { sql: "SELECT elevation FROM open_meteo.main.elevation(52.52, 13.41)", description: "Terrain elevation at Berlin (metres)." },
    { sql: "SELECT latitude, longitude, elevation FROM open_meteo.main.elevation(27.99, 86.93)", description: "Near the summit of Everest." },
    {
      sql:
        "SELECT c.name, e.elevation FROM (VALUES ('Berlin', 52.52, 13.41), ('Everest', 27.99, 86.93)) AS c(name, lat, lon), " +
        "LATERAL open_meteo.main.elevation(c.lat, c.lon) AS e",
      description: "Elevation for a whole table of coordinates in one correlated join.",
    },
    {
      sql:
        "SELECT g.name, e.elevation FROM open_meteo.main.geocoding('Denver', count := 1) AS g, " +
        "LATERAL open_meteo.main.elevation(g.latitude, g.longitude) AS e",
      description: "Elevation for a place looked up by name rather than by coordinate.",
    },
    {
      sql:
        "SELECT p.city, e.elevation FROM (VALUES ('Denver'), ('La Paz'), ('Amsterdam')) AS p(city), " +
        "LATERAL open_meteo.main.geocoding(p.city, count := 1) AS g, " +
        "LATERAL open_meteo.main.elevation(g.latitude, g.longitude) AS e ORDER BY e.elevation DESC",
      description: "Rank a column of place names by terrain height, geocoding each one.",
    },
];

/**
 * Result-cache advertisement for `elevation` (`vgi.cache.*`).
 *
 * The strongest case in this worker: terrain elevation is a pure function of
 * (latitude, longitude) over a fixed Copernicus DEM. There is no model run to
 * align to — hence no `/data/<model>/static/meta.json` on its host, same as
 * [[geocoding]] — and unlike a place database it is not even revised, so the
 * window is set by how long we are willing to trust a coordinate rather than by
 * anything upstream. 30 days is arbitrary in the way an immutable value's TTL
 * always is; `staleIfError` runs to 90 so a rate-limited upstream never fails a
 * query for a number that cannot have changed.
 *
 * `perValue` earns less here than it does for `geocoding`, and knowingly so:
 * `/v1/elevation` takes comma-separated coordinates, so ELEVATION_BATCH already
 * amortises one upstream call across 100 input rows, and the framework warns
 * that a per-value serve only pays back when it is cheaper than calling the
 * worker. What it still buys is the *repeat* query — a LATERAL over the same
 * coordinates in a later statement or session serves entirely from the memo
 * instead of re-batching, and the whole-result entry (ttl alone) covers the
 * rest. A DEM lookup is also about as safe a memo as exists: deterministic,
 * side-effect free, and never revised.
 */
const ELEVATION_CACHE = {
  ttl: 30 * 24 * 60 * 60,
  perValue: true,
  staleIfError: 90 * 24 * 60 * 60,
};

const elevationBase = defineRowTransformFunction<ElevationArgs>({
  name: "elevation",
  description: "Terrain elevation (90m DEM) for a coordinate (Open-Meteo elevation).",
  args: { latitude: float64(), longitude: float64() },
  argDocs: {
    latitude: "Latitude in degrees north (WGS84).",
    longitude: "Longitude in degrees east (WGS84).",
  },
  projectionPushdown: true,
  // One call = one /v1/elevation request = one reply, so the extension stores
  // per-value entries per call (a continued call would store none).
  inputRowsPerCall: ELEVATION_BATCH,
  categories: ["weather", "reference"],
  tags: {
    "vgi.example_queries": exampleQueriesTag(ELEVATION_EXAMPLES),
    "vgi.category": "reference",
    "vgi.doc_llm":
      "Terrain elevation for a coordinate, from Open-Meteo's 90 m digital elevation model. " +
      "Supply latitude/longitude in WGS84 degrees; it returns a single row echoing the requested " +
      "coordinate plus its `elevation` in metres above sea level. Use it for altitude lookups or to " +
      "enrich a coordinate before charting weather against terrain height. If you have a place name " +
      "rather than a coordinate, join `geocoding(...)` in front of it — both arguments take column " +
      "references, so name → elevation is one query.",
    "vgi.doc_md": [
      "## elevation",
      "",
      "Terrain elevation (metres above sea level) for a coordinate, sampled from a 90 m digital elevation model (Copernicus DEM).",
      "",
      "Returns exactly one row per coordinate: the requested `latitude` and `longitude` echoed back, plus `elevation`. `elevation` is null where the model has no value for the point (open ocean, for instance). Coordinates may come from a column, and the endpoint takes them in batches of 100, so resolving a whole table of points costs one request per 100 rows rather than one per row.",
      "",
      "Place names go through `geocoding(...)` first; because its output columns can feed these arguments directly, that is still a single query — one request resolves the name, one resolves the height.",
    ].join("\n"),
    "vgi.result_columns_schema": resultColumnsSchema(ELEVATION_SCHEMA),
    ...ELEVATION_SEMANTIC_TAGS,
  },
  onBind: () => ({ outputSchema: ELEVATION_SCHEMA }),
  process: async (params, batch, out) => {
    const apikey = apiKeyFromParams(params);

    const pending: { row: number; lat: number; lon: number }[] = [];
    for (let row = 0; row < batch.numRows; row++) {
      const lat = cell(batch, "latitude", row);
      const lon = cell(batch, "longitude", row);
      if (lat === null || lon === null) continue;
      pending.push({ row, lat: Number(lat), lon: Number(lon) });
    }

    // Chunk the batch into multi-coordinate calls rather than one call per row.
    const chunks: (typeof pending)[] = [];
    for (let i = 0; i < pending.length; i += ELEVATION_BATCH) {
      chunks.push(pending.slice(i, i + ELEVATION_BATCH));
    }

    const responses = await mapLimit(chunks, MAX_UPSTREAM_CONCURRENCY, (chunk) =>
      omGet(
        "api.open-meteo.com",
        "/v1/elevation",
        {
          latitude: chunk.map((p) => p.lat).join(","),
          longitude: chunk.map((p) => p.lon).join(","),
        },
        { apikey, ttlMs: 24 * 60 * 60 * 1000 },
      ),
    );

    const cols: Record<string, any[]> = { latitude: [], longitude: [], elevation: [] };
    const parentRows: number[] = [];

    for (let c = 0; c < chunks.length; c++) {
      // Positional: the response's Nth elevation belongs to the Nth coordinate
      // we sent. A short array (upstream returned fewer) yields null, never a
      // silent shift onto the wrong row.
      const elev: any[] = Array.isArray(responses[c]?.elevation) ? responses[c].elevation : [];
      for (let j = 0; j < chunks[c].length; j++) {
        const p = chunks[c][j];
        cols.latitude.push(p.lat);
        cols.longitude.push(p.lon);
        cols.elevation.push(j < elev.length && elev[j] != null ? Number(elev[j]) : null);
        parentRows.push(p.row);
      }
    }

    // As in geocoding: cache keys merge over the provenance map, and the
    // extension latches the advertisement from the exchange's first output.
    out.emit(
      batchFromColumns(cols, params.outputSchema),
      cacheControlMetadata(ELEVATION_CACHE, parentRowsMetadata(parentRows, parentRows.length)),
    );
  },
  examples: ELEVATION_EXAMPLES,
});

const elevation = withArgConstraints(elevationBase, {
  latitude: LATITUDE_CONSTRAINT,
  longitude: LONGITUDE_CONSTRAINT,
});

export const allWeatherFunctions: VgiFunction[] = [
  ...blockFunctions,
  geocoding,
  elevation,
];

export { blockFunctions, geocoding, elevation };
