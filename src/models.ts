// Published selector snapshot, intentionally not a runtime allowlist.
import snapshot from "./models.json";
import { ENDPOINTS } from "./endpoints.js";

export const modelRows = ENDPOINTS.filter(e => e.args.model || e.args.models).flatMap(endpoint => {
  const family = endpoint.category === "previous-runs" ? "forecast" : endpoint.category;
  const source = snapshot.families[family as keyof typeof snapshot.families];
  if (!source) throw new Error(`Missing model discovery family for ${endpoint.name}`);
  const defaultModel = endpoint.args.model ? "best_match" : endpoint.defaultModels || "best_match";
  const models = [...source.models];
  if (!models.some(m => m.id === defaultModel)) {
    models.push({ id: defaultModel, name: "Worker default selector", notes: "Default used by this worker; may be a provider compatibility alias." });
  }
  return models.map(m => ({
    function_name: endpoint.name, parameter_name: endpoint.args.model ? "model" : "models",
    model_id: m.id, name: m.name, notes: m.notes, is_default: m.id === defaultModel,
    source_url: source.source_url, source_revision: snapshot.source_revision, checked_on: snapshot.checked_on,
  }));
});

const quote = (v: string | boolean): string => typeof v === "boolean" ? String(v) : `'${v.replaceAll("'", "''")}'`;
const doc = "Documented Open-Meteo model selectors by worker function. Filter function_name and pass model_id to parameter_name. " +
  "This bundled snapshot includes provider status notes, discontinued products and the worker's default aliases; it is not an exhaustive allowlist or a guarantee of data for every location, date or variable. " +
  "Previous-runs uses the forecast selector list, as documented by Open-Meteo. source_revision and checked_on identify the snapshot. " +
  "New upstream selectors remain accepted. model takes one id; models takes comma-separated ids. Empty models preserves the provider default.";

export const MODELS_VIEW = {
  name: "models",
  definition: "SELECT * FROM (VALUES " + modelRows.map(r => `(${Object.values(r).map(quote).join(", ")})`).join(", ") +
    ") AS m(function_name, parameter_name, model_id, name, notes, is_default, source_url, source_revision, checked_on)",
  comment: "Documented model selectors by weather function, with defaults and snapshot provenance.",
  columnComments: {
    function_name: "Worker function to which this selector applies.", parameter_name: "Argument accepting model_id: model or models.",
    model_id: "Documented selector or worker default alias to pass as text.", name: "Provider's model label.",
    notes: "Provider status or resolution notes, including discontinued models.", is_default: "Whether this is the worker's default selector for the function.",
    source_url: "Pinned provider source used to build this family snapshot.", source_revision: "Provider website commit SHA.", checked_on: "Snapshot retrieval date (YYYY-MM-DD).",
  },
  tags: {
    "vgi.title": "Weather Model Selectors", "vgi.category": "reference", domain: "weather",
    "vgi.keywords": JSON.stringify(["models", "selectors", "forecast", "climate", "lookup"]),
    "vgi.doc_llm": doc, "vgi.doc_md": "## models\n\n" + doc,
    "vgi.executable_examples": JSON.stringify([{
      name: "climate_default_model", description: "Discover this worker's default climate selector",
      sql: "SELECT model_id FROM open_meteo.main.models WHERE function_name = 'climate_daily' AND is_default ORDER BY model_id",
      expected_result: [{ model_id: "MRI_AGCM3_2_S" }],
    }]),
    "vgi.example_queries": JSON.stringify([{
      description: "Discover historical reanalysis selectors and their status",
      sql: "SELECT model_id, name, notes FROM open_meteo.main.models WHERE function_name = 'historical_hourly' ORDER BY model_id",
    }]),
  },
};
