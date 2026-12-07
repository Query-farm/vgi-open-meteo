"""Refresh the documented model selector snapshot from a pinned provider revision.

Run: python3 scripts/refresh-models.py <open-meteo-website commit SHA>
Only literal value/label/caption objects are parsed; upstream code is never executed.
"""

import ast
import datetime
import json
from pathlib import Path
import re
import sys
from urllib.request import urlopen

revision = sys.argv[1]
if not re.fullmatch(r"[0-9a-f]{40}", revision):
    raise ValueError("Pass a full open-meteo-website commit SHA")
families = {}
for family, page in {
    "forecast": "", "historical": "historical-weather-api/",
    "ensemble": "ensemble-api/", "climate": "climate-api/",
}.items():
    source = f"https://raw.githubusercontent.com/open-meteo/open-meteo-website/{revision}/src/routes/en/docs/{page}options.ts"
    with urlopen(source, timeout=30) as response:
        text = response.read().decode()
    # Discard whole-line comments before selecting the literal array.
    text = re.sub(r"^\s*//.*$", "", text, flags=re.M)
    match = re.search(r"export const models[^=]*= (\[.*?^\];)", text, re.S | re.M)
    if match is None:
        raise ValueError(f"No literal models array in {source}")
    body = match[1]
    models = []
    for obj in re.findall(r"\{([^{}]+)\}", body):
        fields = dict((key, ast.literal_eval(value)) for key, value in re.findall(
            r"(value|label|caption):\s*('(?:\\.|[^'\\])*')", obj))
        if "value" not in fields or "label" not in fields:
            raise ValueError(f"Unsupported model object in {source}: {obj}")
        models.append({"id": fields["value"], "name": fields["label"], "notes": fields.get("caption", "")})
    if not models or len(models) != len(re.findall(r"\bvalue:", body)) or len({m['id'] for m in models}) != len(models):
        raise ValueError(f"Incomplete or duplicate model extraction from {source}")
    families[family] = {"source_url": source, "models": models}
snapshot = {"source_revision": revision, "checked_on": datetime.date.today().isoformat(), "families": families}
Path(__file__).resolve().parents[1].joinpath("src/models.json").write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n")
