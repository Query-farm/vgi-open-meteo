import { expect, test } from "bun:test";
import { modelRows } from "../../src/models.js";
import { ENDPOINTS } from "../../src/endpoints.js";

test("model discovery covers each selectable endpoint with one default and unique ids", () => {
  for (const endpoint of ENDPOINTS.filter(e => e.args.model || e.args.models)) {
    const rows = modelRows.filter(r => r.function_name === endpoint.name);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.filter(r => r.is_default)).toHaveLength(1);
    expect(new Set(rows.map(r => r.model_id)).size).toBe(rows.length);
  }
  expect(modelRows.some(r => r.function_name === "historical_hourly" && r.model_id === "era5")).toBe(true);
  expect(modelRows.some(r => r.function_name === "forecast_hourly" && r.model_id === "era5")).toBe(false);
  expect(modelRows.filter(r => r.function_name === "climate_daily")).toHaveLength(7);
});
