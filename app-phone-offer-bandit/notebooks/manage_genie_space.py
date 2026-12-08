#!/usr/bin/env python3
"""Validate, create, update and round-trip the Phone Offer Bandit - MX and US Genie space.

Adapted from app-real-estate/application/scripts/manage_genie_space.py. The template is
notebooks/genie_space.json, with {{CATALOG}} and {{SCHEMA}} placeholders for the five tables.
The existing space is updated in place (--space-id), not recreated.

Local validation (no workspace calls):
    python3 notebooks/manage_genie_space.py

Create the space (needs a SQL warehouse ID and a workspace folder for the space):
    python3 notebooks/manage_genie_space.py --profile <profile> \
        --warehouse-id "$DATABRICKS_WAREHOUSE_ID" --parent-path "/Workspace/Users/<your-user-name>" --apply

Update an existing space:
    python3 notebooks/manage_genie_space.py --profile <profile> \
        --space-id "$DATABRICKS_GENIE_SPACE_ID" --warehouse-id "$DATABRICKS_WAREHOUSE_ID" --apply
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any

TITLE = "Phone Offer Bandit - MX and US"
DESCRIPTION = "Synthetic phone-financing offer bandit for Mexico (MXN) and the US (USD): why offers win or lose, and the audit trail of decisions."
TABLES = ("applications", "bandit_recommendations", "decision_log", "loan_outcomes", "states")
IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,254}")
REQUIRED_POLICY_WORDS = ("synthetic", "decision_log", "lakebase", "offer a", "channel", "country_code", "mxn", "usd")


def render(template_path: Path, catalog: str, schema: str) -> dict[str, Any]:
    if not IDENTIFIER.fullmatch(catalog) or not IDENTIFIER.fullmatch(schema):
        raise ValueError("catalog and schema must be plain identifiers (letters, digits, underscore)")
    text = template_path.read_text(encoding="utf-8").replace("{{CATALOG}}", catalog).replace("{{SCHEMA}}", schema)
    space = json.loads(text)
    normalize_ids(space)
    for source in space.get("data_sources", {}).get("tables", []):
        source.get("column_configs", []).sort(key=lambda item: item["column_name"])
    validate(space, catalog, schema)
    return space


def normalize_ids(value: object) -> None:
    """Convert readable template IDs to stable API-compatible opaque IDs."""
    if isinstance(value, dict):
        if isinstance(value.get("id"), str):
            value["id"] = hashlib.sha256(value["id"].encode()).hexdigest()[:32]
        for child in value.values():
            normalize_ids(child)
    elif isinstance(value, list):
        for child in value:
            normalize_ids(child)
        if value and all(isinstance(child, dict) and isinstance(child.get("id"), str) for child in value):
            value.sort(key=lambda child: child["id"])


def validate(space: dict[str, Any], catalog: str, schema: str) -> None:
    if space.get("version") != 2:
        raise ValueError("Genie serialized_space version must be 2")
    expected = sorted(f"{catalog}.{schema}.{name}" for name in TABLES)
    actual = sorted(item.get("identifier") for item in space.get("data_sources", {}).get("tables", []))
    if actual != expected:
        raise ValueError(f"Genie space must contain exactly the five tables: {expected}")
    policy = " ".join(
        " ".join(entry.get("content", [])) for entry in space.get("instructions", {}).get("text_instructions", [])
    ).lower()
    missing = [word for word in REQUIRED_POLICY_WORDS if word not in policy]
    if missing:
        raise ValueError(f"instructions are missing: {missing}")
    examples = space.get("instructions", {}).get("example_question_sqls", [])
    benchmarks = space.get("benchmarks", {}).get("questions", [])
    if len(examples) < 5 or len(benchmarks) < 5:
        raise ValueError("at least five examples and benchmarks are required")
    allowed = {f"{catalog}.{schema}.{name}" for name in TABLES}
    for entry in examples + benchmarks:
        raw = entry.get("sql") or entry.get("answer", [{}])[0].get("content", [])
        sql = " ".join(raw)
        if "{{" in sql:
            raise ValueError(f"unresolved placeholder in {entry.get('id')}")
        if re.search(r"\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE)\b", sql, re.I):
            raise ValueError(f"benchmark SQL must be read-only: {entry.get('id')}")
        referenced = set(re.findall(r"\b([A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*)\b", sql))
        if not referenced or not referenced <= allowed:
            raise ValueError(f"SQL in {entry.get('id')} must reference only the five tables: {sorted(referenced)}")
        # Two countries: every example and benchmark must filter or group by country.
        if "country_code" not in sql.lower():
            raise ValueError(f"SQL in {entry.get('id')} must filter or group by country_code")


def api(profile: str | None, method: str, path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    command = ["databricks", "api", method, path]
    if profile:
        command += ["--profile", profile]
    if payload is not None:
        command += ["--json", json.dumps(payload)]
    # Inherit the caller's environment, so the CLI uses the token storage configured for the profile
    # (OS keyring or plaintext). Forcing plaintext breaks keyring-backed profiles.
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError(f"Databricks API {method.upper()} {path} failed: {result.stderr.strip()}")
    return json.loads(result.stdout or "{}")


def apply(space: dict[str, Any], profile: str | None, warehouse: str, parent_path: str | None, space_id: str | None) -> str:
    payload: dict[str, Any] = {
        "title": TITLE,
        "description": DESCRIPTION,
        "warehouse_id": warehouse,
        "serialized_space": json.dumps(space, separators=(",", ":")),
    }
    if space_id:
        response = api(profile, "patch", f"/api/2.0/genie/spaces/{space_id}", payload)
        result_id = response.get("space_id", space_id)
    else:
        if not parent_path:
            raise ValueError("--parent-path is required when creating a space")
        payload["parent_path"] = parent_path
        response = api(profile, "post", "/api/2.0/genie/spaces", payload)
        result_id = response["space_id"]
    fetched = api(profile, "get", f"/api/2.0/genie/spaces/{result_id}?include_serialized_space=true")
    actual = json.loads(fetched["serialized_space"])
    catalog, schema = space["data_sources"]["tables"][0]["identifier"].split(".")[:2]
    validate(actual, catalog, schema)
    if fetched.get("warehouse_id") != warehouse:
        raise RuntimeError("round-trip warehouse mismatch")
    return result_id


def main() -> None:
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument("--template", type=Path, default=here / "genie_space.json")
    parser.add_argument("--catalog", default=os.getenv("UC_CATALOG", "main"))
    parser.add_argument("--schema", default=os.getenv("UC_SCHEMA", "offer_bandit"))
    parser.add_argument("--warehouse-id", default=os.getenv("DATABRICKS_WAREHOUSE_ID"))
    parser.add_argument("--profile", default=os.getenv("DATABRICKS_CONFIG_PROFILE"))
    parser.add_argument("--parent-path", default=os.getenv("GENIE_PARENT_PATH"))
    parser.add_argument("--space-id", default=os.getenv("DATABRICKS_GENIE_SPACE_ID"))
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    space = render(args.template, args.catalog, args.schema)
    if not args.apply:
        print(json.dumps({"valid": True, "title": TITLE, "tables": len(TABLES)}, indent=2))
        return
    if not args.warehouse_id:
        raise SystemExit("--warehouse-id (or DATABRICKS_WAREHOUSE_ID) is required with --apply")
    print(apply(space, args.profile, args.warehouse_id, args.parent_path, args.space_id))


if __name__ == "__main__":
    main()
