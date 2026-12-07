// Endpoint configuration for the Open-Meteo "block" table functions.
//
// Every Open-Meteo weather endpoint returns the same shape: a `hourly` /
// `daily` / `current` block of parallel arrays (or, for `current`, scalars)
// keyed by `time`. That uniformity lets one generator (defineWeatherFunction in
// functions.ts) drive all of them — each function is just an EndpointConfig:
// host + path + which block + a fixed, curated list of variables + which
// request arguments it accepts. Mirrors how the old code used TripConfig.

export type BlockKind = "hourly" | "daily" | "current";

/** A weather variable = one output column. `kind` picks the Arrow type. */
export interface WeatherVar {
  name: string;
  kind: "double" | "int" | "bool" | "timestamp";
  /** Open-Meteo's own label for the variable; becomes the column comment. */
  label?: string;
}

const d = (name: string, label?: string): WeatherVar => ({ name, kind: "double", label });
const i = (name: string, label?: string): WeatherVar => ({ name, kind: "int", label });
const b = (name: string, label?: string): WeatherVar => ({ name, kind: "bool", label });
const ts = (name: string, label?: string): WeatherVar => ({ name, kind: "timestamp", label });

/** Which request arguments (beyond latitude/longitude) a function accepts. */
export interface EndpointArgs {
  /** forecast_days + past_days (relative range). */
  forecastDays?: boolean;
  /** start_date + end_date — required positional args (archive / climate). */
  dateRange?: boolean;
  /** timezone (defaults to auto for daily blocks, GMT otherwise). */
  timezone?: boolean;
  /** temperature_unit / wind_speed_unit / precipitation_unit. */
  units?: boolean;
  /** One forecast/archive model selection, preserving a fixed output schema. */
  model?: boolean;
  /** models (comma-separated). */
  models?: boolean;
}

export interface EndpointConfig {
  name: string;
  description: string;
  host: string;
  path: string;
  block: BlockKind;
  variables: WeatherVar[];
  args: EndpointArgs;
  categories: string[];
  /** Primary `vgi.category` slug — must be a name in the schema's category registry. */
  category: string;
  /** Cache TTL (ms). Forecasts are short-lived; archives are effectively static. */
  cacheTtlMs: number;
  /** Default for forecast_days when args.forecastDays is set. */
  defaultForecastDays?: number;
  /** Default models string (climate needs at least one). */
  defaultModels?: string;
  /**
   * Two place names used by the generated *geocoded* examples — the shape a
   * human actually starts from (`geocoding('Scheveningen')` rather than
   * `(52.10, 4.28)`). Defaults to Berlin/Tokyo; the marine endpoints override
   * it because a city centroid inland resolves to all-null waves.
   */
  examplePlaces?: [string, string];
  /**
   * Variables to REQUEST, when that differs from the columns returned.
   * The ensemble endpoint expands one requested variable into a control column
   * plus one column per perturbed member, and rejects the member names as
   * request parameters — so `variables` (the output schema) lists every member
   * while this lists only the base variable actually sent to the API.
   * Defaults to the names in `variables`.
   */
  requestVariables?: string[];
}

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// Variable lists (fixed columns per function)
//
// Every documented surface variable of each endpoint, as listed in the
// open-meteo-website docs (src/routes/en/docs/**/options.ts) and accepted by
// the live API (an unknown name is a 400). Pressure-level variables, the
// legacy aliases (weathercode, windspeed_10m_max, ...) and minutely_15 are
// left out. The columns the functions shipped with come first, in their old
// order; the rest follow in the docs' order.
//
// A wide schema costs nothing per query: the functions push projection down
// and request only the variables a query selects (see defineWeatherFunction).
// A variable that is valid for the endpoint but has no data at a location or
// for the selected model comes back NULL.
// ---------------------------------------------------------------------------

const FORECAST_HOURLY: WeatherVar[] = [
  d("temperature_2m", "Temperature (2 m)"),
  d("relative_humidity_2m", "Relative Humidity (2 m)"),
  d("dew_point_2m", "Dewpoint (2 m)"),
  d("apparent_temperature", "Apparent Temperature"),
  d("precipitation", "Precipitation (rain + snow)"),
  d("precipitation_probability", "Precipitation Probability"),
  d("rain", "Rain"),
  d("snowfall", "Snowfall"),
  i("weather_code", "Weather code"),
  d("pressure_msl", "Sea Level Pressure"),
  d("cloud_cover", "Cloud Cover Total"),
  d("visibility", "Visibility"),
  d("wind_speed_10m", "Wind Speed (10 m)"),
  d("wind_direction_10m", "Wind Direction (10 m)"),
  d("wind_gusts_10m", "Wind Gusts (10 m)"),
  d("uv_index", "UV Index"),
  b("is_day", "Is Day or Night"),
  d("showers", "Showers"),
  d("snow_depth", "Snow depth"),
  d("surface_pressure", "Surface Pressure"),
  d("cloud_cover_low", "Cloud Cover Low"),
  d("cloud_cover_mid", "Cloud Cover Mid"),
  d("cloud_cover_high", "Cloud Cover High"),
  d("evapotranspiration", "Evapotranspiration"),
  d("et0_fao_evapotranspiration", "Reference Evapotranspiration (ET₀)"),
  d("vapour_pressure_deficit", "Vapour Pressure Deficit"),
  d("wind_speed_80m", "Wind Speed (80 m)"),
  d("wind_speed_120m", "Wind Speed (120 m)"),
  d("wind_speed_180m", "Wind Speed (180 m)"),
  d("wind_direction_80m", "Wind Direction (80 m)"),
  d("wind_direction_120m", "Wind Direction (120 m)"),
  d("wind_direction_180m", "Wind Direction (180 m)"),
  d("temperature_80m", "Temperature (80 m)"),
  d("temperature_120m", "Temperature (120 m)"),
  d("temperature_180m", "Temperature (180 m)"),
  d("soil_temperature_0cm", "Soil Temperature (0 cm)"),
  d("soil_temperature_6cm", "Soil Temperature (6 cm)"),
  d("soil_temperature_18cm", "Soil Temperature (18 cm)"),
  d("soil_temperature_54cm", "Soil Temperature (54 cm)"),
  d("soil_moisture_0_to_1cm", "Soil Moisture (0-1 cm)"),
  d("soil_moisture_1_to_3cm", "Soil Moisture (1-3 cm)"),
  d("soil_moisture_3_to_9cm", "Soil Moisture (3-9 cm)"),
  d("soil_moisture_9_to_27cm", "Soil Moisture (9-27 cm)"),
  d("soil_moisture_27_to_81cm", "Soil Moisture (27-81 cm)"),
  d("uv_index_clear_sky", "UV Index Clear Sky"),
  d("sunshine_duration", "Sunshine Duration"),
  d("wet_bulb_temperature_2m", "Wet Bulb Temperature (2 m)"),
  d("total_column_integrated_water_vapour", "Total Column Integrated Water Vapour"),
  d("cape", "CAPE"),
  d("lifted_index", "Lifted Index"),
  d("convective_inhibition", "Convective Inhibition"),
  d("freezing_level_height", "Freezing Level Height"),
  d("boundary_layer_height", "Boundary Layer Height PBL"),
  d("shortwave_radiation", "Shortwave Solar Radiation GHI"),
  d("direct_radiation", "Direct Solar Radiation"),
  d("diffuse_radiation", "Diffuse Solar Radiation DHI"),
  d("direct_normal_irradiance", "Direct Normal Irradiance DNI"),
  d("global_tilted_irradiance", "Global Tilted Radiation GTI"),
  d("terrestrial_radiation", "Terrestrial Solar Radiation"),
  d("shortwave_radiation_instant", "Shortwave Solar Radiation GHI (Instant)"),
  d("direct_radiation_instant", "Direct Solar Radiation (Instant)"),
  d("diffuse_radiation_instant", "Diffuse Solar Radiation DHI (Instant)"),
  d("direct_normal_irradiance_instant", "Direct Normal Irradiance DNI (Instant)"),
  d("global_tilted_irradiance_instant", "Global Tilted Radiation GTI (Instant)"),
  d("terrestrial_radiation_instant", "Terrestrial Solar Radiation (Instant)"),
];

// The archive API exposes a different hourly set from the forecast API (no
// visibility / uv_index / precipitation_probability; 100 m winds and 0-255 cm
// soil layers instead of the forecast's levels) and 400s on unknown variables.
const ARCHIVE_HOURLY: WeatherVar[] = [
  d("temperature_2m", "Temperature (2 m)"),
  d("relative_humidity_2m", "Relative Humidity (2 m)"),
  d("dew_point_2m", "Dewpoint (2 m)"),
  d("apparent_temperature", "Apparent Temperature"),
  d("precipitation", "Precipitation (rain + snow)"),
  d("rain", "Rain"),
  d("snowfall", "Snowfall"),
  i("weather_code", "Weather code"),
  d("pressure_msl", "Sea Level Pressure"),
  d("surface_pressure", "Surface Pressure"),
  d("cloud_cover", "Cloud Cover Total"),
  d("wind_speed_10m", "Wind Speed (10 m)"),
  d("wind_direction_10m", "Wind Direction (10 m)"),
  d("wind_gusts_10m", "Wind Gusts (10 m)"),
  d("shortwave_radiation", "Shortwave Solar Radiation GHI"),
  d("snow_depth", "Snow depth"),
  d("cloud_cover_low", "Cloud Cover Low"),
  d("cloud_cover_mid", "Cloud Cover Mid"),
  d("cloud_cover_high", "Cloud Cover High"),
  d("et0_fao_evapotranspiration", "Reference Evapotranspiration (ET₀)"),
  d("vapour_pressure_deficit", "Vapour Pressure Deficit"),
  d("wind_speed_100m", "Wind Speed (100 m)"),
  d("wind_direction_100m", "Wind Direction (100 m)"),
  d("soil_temperature_0_to_7cm", "Soil Temperature (0-7 cm)"),
  d("soil_temperature_7_to_28cm", "Soil Temperature (7-28 cm)"),
  d("soil_temperature_28_to_100cm", "Soil Temperature (28-100 cm)"),
  d("soil_temperature_100_to_255cm", "Soil Temperature (100-255 cm)"),
  d("soil_moisture_0_to_7cm", "Soil Moisture (0-7 cm)"),
  d("soil_moisture_7_to_28cm", "Soil Moisture (7-28 cm)"),
  d("soil_moisture_28_to_100cm", "Soil Moisture (28-100 cm)"),
  d("soil_moisture_100_to_255cm", "Soil Moisture (100-255 cm)"),
  d("soil_temperature_0_to_100cm", "Soil Temperature (0-100 cm)"),
  d("soil_moisture_0_to_100cm", "Soil Moisture (0-100 cm)"),
  d("soil_moisture_index_0_to_7cm", "Soil Moisture Index (0-7 cm)"),
  d("soil_moisture_index_7_to_28cm", "Soil Moisture Index (7-28 cm)"),
  d("soil_moisture_index_28_to_100cm", "Soil Moisture Index (28-100 cm)"),
  d("soil_moisture_index_0_to_100cm", "Soil Moisture Index (0-100 cm)"),
  d("boundary_layer_height", "Boundary Layer Height PBL"),
  d("wet_bulb_temperature_2m", "Wet Bulb Temperature (2 m)"),
  d("total_column_integrated_water_vapour", "Total Column Integrated Water Vapour"),
  b("is_day", "Is Day or Night"),
  d("sunshine_duration", "Sunshine Duration"),
  d("albedo", "Albedo (only CERRA)"),
  d("snow_depth_water_equivalent", "Snow Depth Water Equivalent (only CERRA)"),
  d("direct_radiation", "Direct Solar Radiation"),
  d("diffuse_radiation", "Diffuse Solar Radiation DHI"),
  d("direct_normal_irradiance", "Direct Normal Irradiance DNI"),
  d("global_tilted_irradiance", "Global Tilted Radiation GTI"),
  d("terrestrial_radiation", "Terrestrial Solar Radiation"),
  d("shortwave_radiation_instant", "Shortwave Solar Radiation GHI (Instant)"),
  d("direct_radiation_instant", "Direct Solar Radiation (Instant)"),
  d("diffuse_radiation_instant", "Diffuse Solar Radiation DHI (Instant)"),
  d("direct_normal_irradiance_instant", "Direct Normal Irradiance DNI (Instant)"),
  d("global_tilted_irradiance_instant", "Global Tilted Radiation GTI (Instant)"),
  d("terrestrial_radiation_instant", "Terrestrial Solar Radiation (Instant)"),
];

const FORECAST_DAILY: WeatherVar[] = [
  i("weather_code", "Weather code"),
  d("temperature_2m_max", "Maximum Temperature (2 m)"),
  d("temperature_2m_min", "Minimum Temperature (2 m)"),
  d("apparent_temperature_max", "Maximum Apparent Temperature (2 m)"),
  d("apparent_temperature_min", "Minimum Apparent Temperature (2 m)"),
  ts("sunrise", "Sunrise"),
  ts("sunset", "Sunset"),
  d("precipitation_sum", "Precipitation Sum"),
  d("rain_sum", "Rain Sum"),
  d("snowfall_sum", "Snowfall Sum"),
  d("precipitation_hours", "Precipitation Hours"),
  d("wind_speed_10m_max", "Max Wind Speed (10 m)"),
  d("wind_gusts_10m_max", "Maximum Wind Gusts (10 m)"),
  d("wind_direction_10m_dominant", "Dominant Wind Direction (10 m)"),
  d("shortwave_radiation_sum", "Shortwave Radiation Sum"),
  d("uv_index_max", "UV Index"),
  d("uv_index_clear_sky_max", "UV Index Clear Sky"),
  d("daylight_duration", "Daylight Duration"),
  d("sunshine_duration", "Sunshine Duration"),
  d("showers_sum", "Showers Sum"),
  d("precipitation_probability_max", "Precipitation Probability Max"),
  d("et0_fao_evapotranspiration", "Reference Evapotranspiration (ET₀)"),
  d("temperature_2m_mean", "Mean Temperature (2 m)"),
  d("apparent_temperature_mean", "Mean Apparent Temperature (2 m)"),
  d("cape_mean", "Mean CAPE"),
  d("cape_max", "Maximum CAPE"),
  d("cape_min", "Minimum CAPE"),
  d("cloud_cover_mean", "Mean Cloud Cover"),
  d("cloud_cover_max", "Maximum Cloud Cover"),
  d("cloud_cover_min", "Minimum Cloud Cover"),
  d("dew_point_2m_mean", "Mean Dewpoint (2 m)"),
  d("dew_point_2m_max", "Maximum Dewpoint (2 m)"),
  d("dew_point_2m_min", "Minimum Dewpoint (2 m)"),
  d("et0_fao_evapotranspiration_sum", "Reference Evapotranspiration (ET₀)"),
  d("growing_degree_days_base_0_limit_50", "GDD 0-50°C"),
  d("leaf_wetness_probability_mean", "Mean Leaf Wetness Probability"),
  d("precipitation_probability_mean", "Mean Precipitation Probability"),
  d("precipitation_probability_min", "Minimum Precipitation Probability"),
  d("relative_humidity_2m_mean", "Mean Relative Humidity (2 m)"),
  d("relative_humidity_2m_max", "Maximum Relative Humidity (2 m)"),
  d("relative_humidity_2m_min", "Minimum Relative Humidity (2 m)"),
  d("snowfall_water_equivalent_sum", "Snowfall Water Equivalent Sum"),
  d("pressure_msl_mean", "Sea Level Pressure"),
  d("pressure_msl_max", "Maximum Sea Level Pressure"),
  d("pressure_msl_min", "Minimum Sea Level Pressure"),
  d("surface_pressure_mean", "Mean Surface Pressure"),
  d("surface_pressure_max", "Maximum Surface Pressure"),
  d("surface_pressure_min", "Minimum Surface Pressure"),
  d("updraft_max", "Maximum Updraft"),
  d("visibility_mean", "Mean Visibility"),
  d("visibility_min", "Minimum Visibility"),
  d("visibility_max", "Maximum Visibility"),
  d("wind_gusts_10m_mean", "Mean Wind Gusts (10 m)"),
  d("wind_speed_10m_mean", "Mean Wind Speed (10 m)"),
  d("wind_gusts_10m_min", "Minimum Wind Gusts (10 m)"),
  d("wind_speed_10m_min", "Minimum Wind Speed (10 m)"),
  d("wet_bulb_temperature_2m_mean", "Mean Wet Bulb Temperature (2 m)"),
  d("wet_bulb_temperature_2m_max", "Maximum Wet Bulb Temperature (2 m)"),
  d("wet_bulb_temperature_2m_min", "Minimum Wet Bulb Temperature (2 m)"),
  d("vapour_pressure_deficit_max", "Vapour Pressure Deficit"),
  d("soil_moisture_0_to_100cm_mean", "Mean Soil Moisture (0-100 cm)"),
  d("soil_moisture_0_to_10cm_mean", "Mean Soil Moisture (0-10 cm)"),
  d("soil_moisture_0_to_7cm_mean", "Mean Soil Moisture (0-7 cm)"),
  d("soil_moisture_28_to_100cm_mean", "Mean Soil Moisture (28-100 cm)"),
  d("soil_moisture_7_to_28cm_mean", "Mean Soil Moisture (7-28 cm)"),
  d("soil_moisture_index_0_to_100cm_mean", "Mean Soil Moisture Index (0-100 cm)"),
  d("soil_moisture_index_0_to_7cm_mean", "Mean Soil Moisture Index (0-7 cm)"),
  d("soil_moisture_index_100_to_255cm_mean", "Mean Soil Moisture Index (100-255 cm)"),
  d("soil_moisture_index_28_to_100cm_mean", "Mean Soil Moisture Index (28-100 cm)"),
  d("soil_moisture_index_7_to_28cm_mean", "Mean Soil Moisture Index (7-28 cm)"),
  d("soil_temperature_0_to_100cm_mean", "Mean Soil Temperature (0-100 cm)"),
  d("soil_temperature_0_to_7cm_mean", "Mean Soil Temperature (0-7 cm)"),
  d("soil_temperature_28_to_100cm_mean", "Mean Soil Temperature (28-100 cm)"),
  d("soil_temperature_7_to_28cm_mean", "Mean Soil Temperature (7-28 cm)"),
  ts("moonrise", "Moonrise"),
  ts("moonset", "Moonset"),
  d("moon_phase", "Moon Phase"),
];

const CURRENT: WeatherVar[] = [
  d("temperature_2m", "Temperature (2 m)"),
  d("relative_humidity_2m", "Relative Humidity (2 m)"),
  d("apparent_temperature", "Apparent Temperature"),
  b("is_day", "Is Day or Night"),
  d("precipitation", "Precipitation (rain + snow)"),
  i("weather_code", "Weather code"),
  d("cloud_cover", "Cloud Cover Total"),
  d("pressure_msl", "Sea Level Pressure"),
  d("wind_speed_10m", "Wind Speed (10 m)"),
  d("wind_direction_10m", "Wind Direction (10 m)"),
  d("wind_gusts_10m", "Wind Gusts (10 m)"),
  d("dew_point_2m", "Dewpoint (2 m)"),
  d("precipitation_probability", "Precipitation Probability"),
  d("rain", "Rain"),
  d("showers", "Showers"),
  d("snowfall", "Snowfall"),
  d("snow_depth", "Snow depth"),
  d("surface_pressure", "Surface Pressure"),
  d("cloud_cover_low", "Cloud Cover Low"),
  d("cloud_cover_mid", "Cloud Cover Mid"),
  d("cloud_cover_high", "Cloud Cover High"),
  d("visibility", "Visibility"),
  d("evapotranspiration", "Evapotranspiration"),
  d("et0_fao_evapotranspiration", "Reference Evapotranspiration (ET₀)"),
  d("vapour_pressure_deficit", "Vapour Pressure Deficit"),
  d("wind_speed_80m", "Wind Speed (80 m)"),
  d("wind_speed_120m", "Wind Speed (120 m)"),
  d("wind_speed_180m", "Wind Speed (180 m)"),
  d("wind_direction_80m", "Wind Direction (80 m)"),
  d("wind_direction_120m", "Wind Direction (120 m)"),
  d("wind_direction_180m", "Wind Direction (180 m)"),
  d("temperature_80m", "Temperature (80 m)"),
  d("temperature_120m", "Temperature (120 m)"),
  d("temperature_180m", "Temperature (180 m)"),
  d("soil_temperature_0cm", "Soil Temperature (0 cm)"),
  d("soil_temperature_6cm", "Soil Temperature (6 cm)"),
  d("soil_temperature_18cm", "Soil Temperature (18 cm)"),
  d("soil_temperature_54cm", "Soil Temperature (54 cm)"),
  d("soil_moisture_0_to_1cm", "Soil Moisture (0-1 cm)"),
  d("soil_moisture_1_to_3cm", "Soil Moisture (1-3 cm)"),
  d("soil_moisture_3_to_9cm", "Soil Moisture (3-9 cm)"),
  d("soil_moisture_9_to_27cm", "Soil Moisture (9-27 cm)"),
  d("soil_moisture_27_to_81cm", "Soil Moisture (27-81 cm)"),
  d("uv_index", "UV Index"),
  d("uv_index_clear_sky", "UV Index Clear Sky"),
  d("sunshine_duration", "Sunshine Duration"),
  d("wet_bulb_temperature_2m", "Wet Bulb Temperature (2 m)"),
  d("total_column_integrated_water_vapour", "Total Column Integrated Water Vapour"),
  d("cape", "CAPE"),
  d("lifted_index", "Lifted Index"),
  d("convective_inhibition", "Convective Inhibition"),
  d("freezing_level_height", "Freezing Level Height"),
  d("boundary_layer_height", "Boundary Layer Height PBL"),
  d("shortwave_radiation", "Shortwave Solar Radiation GHI"),
  d("direct_radiation", "Direct Solar Radiation"),
  d("diffuse_radiation", "Diffuse Solar Radiation DHI"),
  d("direct_normal_irradiance", "Direct Normal Irradiance DNI"),
  d("global_tilted_irradiance", "Global Tilted Radiation GTI"),
  d("terrestrial_radiation", "Terrestrial Solar Radiation"),
  d("shortwave_radiation_instant", "Shortwave Solar Radiation GHI (Instant)"),
  d("direct_radiation_instant", "Direct Solar Radiation (Instant)"),
  d("diffuse_radiation_instant", "Diffuse Solar Radiation DHI (Instant)"),
  d("direct_normal_irradiance_instant", "Direct Normal Irradiance DNI (Instant)"),
  d("global_tilted_irradiance_instant", "Global Tilted Radiation GTI (Instant)"),
  d("terrestrial_radiation_instant", "Terrestrial Solar Radiation (Instant)"),
];

const AIR_QUALITY: WeatherVar[] = [
  d("pm10", "Particulate Matter PM10"),
  d("pm2_5", "Particulate Matter PM2.5"),
  d("carbon_monoxide", "Carbon Monoxide CO"),
  d("nitrogen_dioxide", "Nitrogen Dioxide NO2"),
  d("sulphur_dioxide", "Sulphur Dioxide SO2"),
  d("ozone", "Ozone O3"),
  d("dust", "Dust"),
  d("uv_index", "UV Index"),
  i("european_aqi", "European AQI"),
  i("us_aqi", "United States AQI"),
  d("carbon_dioxide", "Carbon Dioxide CO2"),
  d("aerosol_optical_depth", "Aerosol Optical Depth"),
  d("uv_index_clear_sky", "UV Index Clear Sky"),
  d("ammonia", "Ammonia NH3 (*)"),
  d("methane", "Methane CH4"),
  d("alder_pollen", "Alder Pollen (*)"),
  d("birch_pollen", "Birch Pollen (*)"),
  d("grass_pollen", "Grass Pollen (*)"),
  d("mugwort_pollen", "Mugwort Pollen (*)"),
  d("olive_pollen", "Olive Pollen (*)"),
  d("ragweed_pollen", "Ragweed Pollen (*)"),
  i("european_aqi_pm2_5", "European AQI PM2.5"),
  i("european_aqi_pm10", "European AQI PM10"),
  i("european_aqi_nitrogen_dioxide", "European AQI NO2"),
  i("european_aqi_ozone", "European AQI O3"),
  i("european_aqi_sulphur_dioxide", "European AQI SO2"),
  i("us_aqi_pm2_5", "United States AQI PM2.5"),
  i("us_aqi_pm10", "United States AQI PM10"),
  i("us_aqi_nitrogen_dioxide", "United States AQI NO2"),
  i("us_aqi_carbon_monoxide", "United States AQI CO"),
  i("us_aqi_ozone", "United States AQI O3"),
  i("us_aqi_sulphur_dioxide", "United States AQI SO2"),
  d("formaldehyde", "Formaldehyde CH₂O"),
  d("glyoxal", "Glyoxal C₂H₂O₂"),
  d("non_methane_volatile_organic_compounds", "Non Methane Volatile Organic Compounds (*)"),
  d("pm10_wildfires", "PM10 caused by wildfires (*)"),
  d("peroxyacyl_nitrates", "Peroxyacyl Nitrates PAN"),
  d("secondary_inorganic_aerosol", "Secondary Inorganic Aerosol (*)"),
  d("residential_elementary_carbon", "Residential Elementary Carbon (*)"),
  d("total_elementary_carbon", "Total Elementary Carbon (*)"),
  d("pm2_5_total_organic_matter", "PM2.5 Total Organic Matter (*)"),
  d("sea_salt_aerosol", "Sea Salt Aerosol"),
  d("nitrogen_monoxide", "Nitrogen Monoxide NO"),
];

const MARINE_HOURLY: WeatherVar[] = [
  d("wave_height", "Wave Height"),
  d("wave_direction", "Wave Direction"),
  d("wave_period", "Wave Period"),
  d("wind_wave_height", "Wind Wave Height"),
  d("wind_wave_direction", "Wind Wave Direction"),
  d("wind_wave_period", "Wind Wave Period"),
  d("swell_wave_height", "Swell Wave Height"),
  d("swell_wave_direction", "Swell Wave Direction"),
  d("swell_wave_period", "Swell Wave Period"),
  d("wave_peak_period", "Wave Peak Period"),
  d("wind_wave_peak_period", "Wind Wave Peak Period"),
  d("swell_wave_peak_period", "Swell Wave Peak Period"),
  d("secondary_swell_wave_height", "Secondary Swell Wave Height"),
  d("secondary_swell_wave_period", "Secondary Swell Wave Period"),
  d("secondary_swell_wave_direction", "Secondary Swell Wave Direction"),
  d("tertiary_swell_wave_height", "Tertiary Swell Wave Height"),
  d("tertiary_swell_wave_period", "Tertiary Swell Wave Period"),
  d("tertiary_swell_wave_direction", "Tertiary Swell Wave Direction"),
  d("sea_level_height_msl", "Sea Level Height including tides (above global mean sea level)"),
  d("sea_surface_temperature", "Sea Surface Temperature SST"),
  d("ocean_current_velocity", "Ocean Current Velocity"),
  d("ocean_current_direction", "Ocean Current Direction"),
  d("invert_barometer_height", "Inverted Barometer Height"),
];

const MARINE_DAILY: WeatherVar[] = [
  d("wave_height_max", "Wave Height Max"),
  d("wave_direction_dominant", "Wave Direction Dominant"),
  d("wave_period_max", "Wave Period Max"),
  d("wind_wave_height_max", "Wind Wave Height Max"),
  d("swell_wave_height_max", "Swell Wave Height Max"),
  d("wind_wave_direction_dominant", "Wind Wave Direction Dominant"),
  d("wind_wave_period_max", "Wind Wave Period Max"),
  d("wind_wave_peak_period_max", "Wind Wave Peak Period Max"),
  d("swell_wave_direction_dominant", "Swell Wave Direction Dominant"),
  d("swell_wave_period_max", "Swell Wave Period Max"),
  d("swell_wave_peak_period_max", "Swell Wave Peak Period Max"),
];

const FLOOD_DAILY: WeatherVar[] = [
  d("river_discharge", "River Discharge"),
  d("river_discharge_mean", "River Discharge Mean"),
  d("river_discharge_median", "River Discharge Median"),
  d("river_discharge_max", "River Discharge Maximum"),
  d("river_discharge_min", "River Discharge Minimum"),
  d("river_discharge_p25", "River Discharge 25th Percentile"),
  d("river_discharge_p75", "River Discharge 75th Percentile"),
];

const CLIMATE_DAILY: WeatherVar[] = [
  d("temperature_2m_max", "Maximum Temperature (2 m)"),
  d("temperature_2m_min", "Minimum Temperature (2 m)"),
  d("temperature_2m_mean", "Mean Temperature (2 m)"),
  d("precipitation_sum", "Precipitation Sum"),
  d("rain_sum", "Rain Sum"),
  d("snowfall_sum", "Snowfall Sum"),
  d("wind_speed_10m_max", "Max Wind Speed (10 m)"),
  d("shortwave_radiation_sum", "Shortwave Radiation Sum"),
  d("wind_speed_10m_mean", "Mean Wind Speed (10 m)"),
  d("cloud_cover_mean", "Mean Cloud Cover"),
  d("relative_humidity_2m_mean", "Mean Relative Humidity (2 m)"),
  d("relative_humidity_2m_max", "Maximum Relative Humidity (2 m)"),
  d("relative_humidity_2m_min", "Minimum Relative Humidity (2 m)"),
  d("dew_point_2m_mean", "Mean Dewpoint (2 m)"),
  d("dew_point_2m_min", "Minimum Dewpoint (2 m)"),
  d("dew_point_2m_max", "Maximum Dewpoint (2 m)"),
  d("pressure_msl_mean", "Sea Level Pressure"),
  d("soil_moisture_0_to_10cm_mean", "Mean Soil Moisture (0-10 cm)"),
  d("et0_fao_evapotranspiration_sum", "Reference Evapotranspiration (ET₀)"),
  d("vapour_pressure_deficit_max", "Vapour Pressure Deficit"),
  d("soil_moisture_0_to_100cm_mean", "Mean Soil Moisture (0-100 cm)"),
  d("soil_moisture_7_to_28cm_mean", "Mean Soil Moisture (7-28 cm)"),
  d("soil_moisture_28_to_100cm_mean", "Mean Soil Moisture (28-100 cm)"),
  d("soil_moisture_index_0_to_100cm_mean", "Mean Soil Moisture Index (0-100 cm)"),
  d("soil_moisture_index_7_to_28cm_mean", "Mean Soil Moisture Index (7-28 cm)"),
  d("soil_moisture_index_28_to_100cm_mean", "Mean Soil Moisture Index (28-100 cm)"),
  d("soil_temperature_0_to_100cm_mean", "Mean Soil Temperature (0-100 cm)"),
  d("soil_temperature_7_to_28cm_mean", "Mean Soil Temperature (7-28 cm)"),
  d("soil_temperature_28_to_100cm_mean", "Mean Soil Temperature (28-100 cm)"),
  d("growing_degree_days_base_0_limit_50", "GDD 0-50°C"),
  d("daylight_duration", "Daylight Duration"),
];

// The archive API has its own daily set: no UV, precipitation probability or
// the convective/visibility aggregates of the forecast API.
const ARCHIVE_DAILY: WeatherVar[] = [
  i("weather_code", "Weather code"),
  d("temperature_2m_max", "Maximum Temperature (2 m)"),
  d("temperature_2m_min", "Minimum Temperature (2 m)"),
  d("apparent_temperature_max", "Maximum Apparent Temperature (2 m)"),
  d("apparent_temperature_min", "Minimum Apparent Temperature (2 m)"),
  ts("sunrise", "Sunrise"),
  ts("sunset", "Sunset"),
  d("precipitation_sum", "Precipitation Sum"),
  d("rain_sum", "Rain Sum"),
  d("snowfall_sum", "Snowfall Sum"),
  d("precipitation_hours", "Precipitation Hours"),
  d("wind_speed_10m_max", "Max Wind Speed (10 m)"),
  d("wind_gusts_10m_max", "Maximum Wind Gusts (10 m)"),
  d("wind_direction_10m_dominant", "Dominant Wind Direction (10 m)"),
  d("shortwave_radiation_sum", "Shortwave Radiation Sum"),
  d("temperature_2m_mean", "Mean Temperature (2 m)"),
  d("apparent_temperature_mean", "Mean Apparent Temperature (2 m)"),
  d("daylight_duration", "Daylight Duration"),
  d("sunshine_duration", "Sunshine Duration"),
  d("et0_fao_evapotranspiration", "Reference Evapotranspiration (ET₀)"),
  d("cloud_cover_mean", "Mean Cloud Cover"),
  d("cloud_cover_max", "Maximum Cloud Cover"),
  d("cloud_cover_min", "Minimum Cloud Cover"),
  d("dew_point_2m_mean", "Mean Dewpoint (2 m)"),
  d("dew_point_2m_max", "Maximum Dewpoint (2 m)"),
  d("dew_point_2m_min", "Minimum Dewpoint (2 m)"),
  d("et0_fao_evapotranspiration_sum", "Reference Evapotranspiration (ET₀)"),
  d("relative_humidity_2m_mean", "Mean Relative Humidity (2 m)"),
  d("relative_humidity_2m_max", "Maximum Relative Humidity (2 m)"),
  d("relative_humidity_2m_min", "Minimum Relative Humidity (2 m)"),
  d("snowfall_water_equivalent_sum", "Snowfall Water Equivalent Sum"),
  d("pressure_msl_mean", "Sea Level Pressure"),
  d("pressure_msl_max", "Maximum Sea Level Pressure"),
  d("pressure_msl_min", "Minimum Sea Level Pressure"),
  d("surface_pressure_mean", "Mean Surface Pressure"),
  d("surface_pressure_max", "Maximum Surface Pressure"),
  d("surface_pressure_min", "Minimum Surface Pressure"),
  d("wind_gusts_10m_mean", "Mean Wind Gusts (10 m)"),
  d("wind_speed_10m_mean", "Mean Wind Speed (10 m)"),
  d("wind_gusts_10m_min", "Minimum Wind Gusts (10 m)"),
  d("wind_speed_10m_min", "Minimum Wind Speed (10 m)"),
  d("wet_bulb_temperature_2m_mean", "Mean Wet Bulb Temperature (2 m)"),
  d("wet_bulb_temperature_2m_max", "Maximum Wet Bulb Temperature (2 m)"),
  d("wet_bulb_temperature_2m_min", "Minimum Wet Bulb Temperature (2 m)"),
  d("vapour_pressure_deficit_max", "Vapour Pressure Deficit"),
  d("soil_moisture_0_to_100cm_mean", "Mean Soil Moisture (0-100 cm)"),
  d("soil_moisture_0_to_7cm_mean", "Mean Soil Moisture (0-7 cm)"),
  d("soil_moisture_28_to_100cm_mean", "Mean Soil Moisture (28-100 cm)"),
  d("soil_moisture_7_to_28cm_mean", "Mean Soil Moisture (7-28 cm)"),
  d("soil_temperature_0_to_100cm_mean", "Mean Soil Temperature (0-100 cm)"),
  d("soil_temperature_0_to_7cm_mean", "Mean Soil Temperature (0-7 cm)"),
  d("soil_temperature_28_to_100cm_mean", "Mean Soil Temperature (28-100 cm)"),
  d("soil_temperature_7_to_28cm_mean", "Mean Soil Temperature (7-28 cm)"),
];


// Previous-runs: the SAME variable from successive earlier model runs, so a
// forecast can be scored against what actually happened. `temperature_2m` is
// the latest run; `_previous_dayN` is the value that run N days ago predicted
// for this same timestamp. Only HOURLY carries the `_previous_dayN` suffixes —
// the API rejects the daily variants (`temperature_2m_max_previous_day1` is a
// 400), so a daily max at a given lead time is computed from these hours.
const PREVIOUS_RUNS_HOURLY: WeatherVar[] = [
  d("temperature_2m"),
  d("temperature_2m_previous_day1"),
  d("temperature_2m_previous_day2"),
  d("temperature_2m_previous_day3"),
  d("temperature_2m_previous_day4"),
  d("temperature_2m_previous_day5"),
  d("temperature_2m_previous_day6"),
  d("temperature_2m_previous_day7"),
  d("precipitation"),
  d("precipitation_previous_day1"),
  d("precipitation_previous_day2"),
  d("precipitation_previous_day3"),
  d("wind_speed_10m"),
  d("wind_speed_10m_previous_day1"),
  d("wind_speed_10m_previous_day2"),
  d("wind_speed_10m_previous_day3"),
];

// Ensemble: one column for the control run plus one per perturbed member, so a
// row is the full spread at a timestamp. Member counts are MODEL-dependent
// (gfs_seamless returns 30, icon_seamless 39), and a model that returns fewer
// simply leaves the extra columns NULL — parseBlock coerces a missing key to
// null rather than failing. Thirty members covers the default GFS ensemble;
// higher-member models are truncated at member30.
const ENSEMBLE_MEMBERS = 30;
const members = (base: string): WeatherVar[] =>
  Array.from({ length: ENSEMBLE_MEMBERS }, (_, k) =>
    d(`${base}_member${String(k + 1).padStart(2, "0")}`),
  );

const ENSEMBLE_HOURLY: WeatherVar[] = [d("temperature_2m"), ...members("temperature_2m")];

const ENSEMBLE_DAILY: WeatherVar[] = [
  d("temperature_2m_max"),
  ...members("temperature_2m_max"),
];

// ---------------------------------------------------------------------------
// Endpoint configs
// ---------------------------------------------------------------------------

export const ENDPOINTS: EndpointConfig[] = [
  {
    name: "forecast_hourly",
    description: "Hourly weather forecast (up to 16 days) for a coordinate.",
    host: "api.open-meteo.com",
    path: "/v1/forecast",
    block: "hourly",
    variables: FORECAST_HOURLY,
    args: { forecastDays: true, timezone: true, units: true, model: true },
    categories: ["weather", "forecast"],
    category: "forecast",
    cacheTtlMs: 10 * MIN,
    defaultForecastDays: 7,
  },
  {
    name: "forecast_daily",
    description: "Daily weather forecast (up to 16 days) for a coordinate.",
    host: "api.open-meteo.com",
    path: "/v1/forecast",
    block: "daily",
    variables: FORECAST_DAILY,
    args: { forecastDays: true, timezone: true, units: true, model: true },
    categories: ["weather", "forecast"],
    category: "forecast",
    cacheTtlMs: 10 * MIN,
    defaultForecastDays: 7,
  },
  {
    name: "forecast_current",
    description: "Current weather conditions for a coordinate.",
    host: "api.open-meteo.com",
    path: "/v1/forecast",
    block: "current",
    variables: CURRENT,
    args: { timezone: true, units: true, model: true },
    categories: ["weather", "realtime"],
    category: "forecast",
    cacheTtlMs: 5 * MIN,
  },
  {
    name: "historical_hourly",
    description: "Hourly historical/reanalysis weather (1940→present) for a coordinate.",
    host: "archive-api.open-meteo.com",
    path: "/v1/archive",
    block: "hourly",
    variables: ARCHIVE_HOURLY,
    args: { dateRange: true, timezone: true, units: true, model: true },
    categories: ["weather", "historical"],
    category: "historical",
    cacheTtlMs: DAY,
  },
  {
    name: "historical_daily",
    description: "Daily historical/reanalysis weather (1940→present) for a coordinate.",
    host: "archive-api.open-meteo.com",
    path: "/v1/archive",
    block: "daily",
    variables: ARCHIVE_DAILY,
    args: { dateRange: true, timezone: true, units: true, model: true },
    categories: ["weather", "historical"],
    category: "historical",
    cacheTtlMs: DAY,
  },
  {
    name: "air_quality_hourly",
    description: "Hourly air-quality (pollutants + AQI) forecast for a coordinate.",
    host: "air-quality-api.open-meteo.com",
    path: "/v1/air-quality",
    block: "hourly",
    variables: AIR_QUALITY,
    args: { forecastDays: true, timezone: true },
    categories: ["weather", "air-quality"],
    category: "air-quality",
    cacheTtlMs: 30 * MIN,
    defaultForecastDays: 5,
  },
  {
    name: "air_quality_current",
    description: "Current air-quality (pollutants + AQI) for a coordinate.",
    host: "air-quality-api.open-meteo.com",
    path: "/v1/air-quality",
    block: "current",
    variables: AIR_QUALITY,
    args: { timezone: true },
    categories: ["weather", "air-quality", "realtime"],
    category: "air-quality",
    cacheTtlMs: 30 * MIN,
  },
  {
    name: "marine_hourly",
    description: "Hourly marine forecast (wave/swell) for a coordinate.",
    host: "marine-api.open-meteo.com",
    path: "/v1/marine",
    block: "hourly",
    variables: MARINE_HOURLY,
    args: { forecastDays: true, timezone: true },
    categories: ["weather", "marine"],
    category: "marine",
    cacheTtlMs: 30 * MIN,
    defaultForecastDays: 7,
    examplePlaces: ["Scheveningen", "Brighton"],
  },
  {
    name: "marine_daily",
    description: "Daily marine forecast (wave/swell maxima) for a coordinate.",
    host: "marine-api.open-meteo.com",
    path: "/v1/marine",
    block: "daily",
    variables: MARINE_DAILY,
    args: { forecastDays: true, timezone: true },
    categories: ["weather", "marine"],
    category: "marine",
    cacheTtlMs: 30 * MIN,
    defaultForecastDays: 7,
    examplePlaces: ["Scheveningen", "Brighton"],
  },
  {
    name: "flood_daily",
    description: "Daily river-discharge / flood forecast for a coordinate.",
    host: "flood-api.open-meteo.com",
    path: "/v1/flood",
    block: "daily",
    variables: FLOOD_DAILY,
    args: { forecastDays: true },
    categories: ["weather", "flood"],
    category: "flood",
    cacheTtlMs: HOUR,
    defaultForecastDays: 30,
  },
  {
    name: "previous_runs_hourly",
    description:
      "Hourly forecasts from successive earlier model runs, for scoring forecast skill by lead time.",
    host: "previous-runs-api.open-meteo.com",
    path: "/v1/forecast",
    block: "hourly",
    variables: PREVIOUS_RUNS_HOURLY,
    args: { forecastDays: true, timezone: true, units: true, models: true },
    categories: ["weather", "forecast", "verification"],
    category: "previous-runs",
    cacheTtlMs: HOUR,
    defaultForecastDays: 1,
  },
  {
    name: "previous_runs_hourly_range",
    description:
      "Hourly forecasts from successive earlier model runs over an explicit start_date/end_date range (archive back to 2021+ for some models).",
    host: "previous-runs-api.open-meteo.com",
    path: "/v1/forecast",
    block: "hourly",
    variables: PREVIOUS_RUNS_HOURLY,
    args: { dateRange: true, timezone: true, units: true, models: true },
    categories: ["weather", "forecast", "verification"],
    category: "previous-runs",
    cacheTtlMs: HOUR,
    defaultForecastDays: 1,
  },
  {
    name: "ensemble_hourly",
    description:
      "Hourly ensemble forecast: control run plus up to 30 perturbed members, one column each.",
    host: "ensemble-api.open-meteo.com",
    path: "/v1/ensemble",
    block: "hourly",
    variables: ENSEMBLE_HOURLY,
    requestVariables: ["temperature_2m"],
    args: { forecastDays: true, timezone: true, units: true, models: true },
    categories: ["weather", "forecast", "ensemble"],
    category: "ensemble",
    cacheTtlMs: 30 * MIN,
    defaultForecastDays: 7,
    defaultModels: "gfs_seamless",
  },
  {
    name: "ensemble_daily",
    description:
      "Daily ensemble maximum temperature: control run plus up to 30 perturbed members.",
    host: "ensemble-api.open-meteo.com",
    path: "/v1/ensemble",
    block: "daily",
    variables: ENSEMBLE_DAILY,
    requestVariables: ["temperature_2m_max"],
    args: { forecastDays: true, timezone: true, units: true, models: true },
    categories: ["weather", "forecast", "ensemble"],
    category: "ensemble",
    cacheTtlMs: 30 * MIN,
    defaultForecastDays: 7,
    defaultModels: "gfs_seamless",
  },
  {
    name: "climate_daily",
    description: "Daily downscaled climate-change projections (1950→2050) for a coordinate.",
    host: "climate-api.open-meteo.com",
    path: "/v1/climate",
    block: "daily",
    variables: CLIMATE_DAILY,
    args: { dateRange: true, timezone: true, models: true },
    categories: ["weather", "climate"],
    category: "climate",
    cacheTtlMs: DAY,
    defaultModels: "MRI_AGCM3_2_S",
  },
];
