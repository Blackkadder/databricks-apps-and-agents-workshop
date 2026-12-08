"""Local tests for the Phone Offer Bandit data notebooks (no workspace, no Spark).

The pure logic lives between `# === PURE: begin` and `# === PURE: end` markers in
generate_data.py and bandit_update.py. These tests execute exactly that code, so they test
what the notebooks ship, not a copy.

Covers two countries: MX (32 states) and US (50 states + DC).

Run from notebooks/:
    python -m pytest tests -q
"""

from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

NOTEBOOKS = Path(__file__).resolve().parents[1]
APP = NOTEBOOKS.parent / "application"
ANCHOR = date(2026, 12, 8)  # fixed anchor so the tests are reproducible
MX_SOUTH_B = ["OAX", "CHP", "GRO", "TAB"]
MX_PLANTED_C = ["JAL", "NLE"]
US_PLANTED_C = ["TX", "FL"]
US_MIDWEST_B = ["OH", "MI", "IN", "WI"]


def load_pure(filename: str) -> dict:
    path = NOTEBOOKS / filename
    text = path.read_text(encoding="utf-8")
    match = re.search(r"# === PURE: begin[^\n]*\n(.*?)# === PURE: end", text, re.S)
    assert match, f"PURE markers missing in {filename}"
    namespace: dict = {"__name__": f"pure_{path.stem}"}
    exec(compile(match.group(1), str(path), "exec"), namespace)  # our own notebook code
    return namespace


GEN = load_pure("generate_data.py")
BANDIT = load_pure("bandit_update.py")


def stats_from(frames: dict, cutoff: date) -> pd.DataFrame:
    """Same aggregation as stats_sql, in pandas, per country, state and offer."""
    apps = frames["applications"]
    loans = frames["loan_outcomes"]
    merged = apps.merge(loans, on="app_id", how="left")
    merged = merged[pd.to_datetime(merged["app_date"]).dt.date >= cutoff].copy()
    merged["is_fpd"] = (merged["accepted"] & (merged["fpd15"] == True)).astype(int)  # noqa: E712
    merged["reward"] = merged["vgm_lc"].fillna(0.0).astype(float)
    return (
        merged.groupby(["country_code", "state_code", "offer"])
        .agg(
            n_apps=("app_id", "size"),
            n_accepted=("accepted", "sum"),
            n_fpd=("is_fpd", "sum"),
            sum_reward=("reward", "sum"),
            sum_sq_reward=("reward", lambda x: float((x * x).sum())),
        )
        .reset_index()
    )


CUTOFF = ANCHOR - timedelta(days=89)


@pytest.fixture(scope="module")
def frames():
    return GEN["build_frames"](seed=GEN["SEED"], anchor=ANCHOR)


@pytest.fixture(scope="module")
def stats(frames):
    return stats_from(frames, CUTOFF)


@pytest.fixture(scope="module")
def recs(stats):
    return BANDIT["compute_recommendations"](stats, seed=BANDIT["SEED"])


def winners_of(recs: pd.DataFrame, country: str) -> dict:
    w = recs[recs["is_winner"] & (recs["country_code"] == country)]
    return dict(zip(w["state_code"], w["offer"]))


def geo_codes(path: Path) -> set:
    geo = json.loads(path.read_text(encoding="utf-8"))
    return {f["properties"]["state_code"] for f in geo["features"]}


# ---------- generator ----------


def test_state_tables_match_app_and_geojson(frames):
    states = frames["states"]
    mx = states[states["country_code"] == "MX"]
    us = states[states["country_code"] == "US"]
    assert len(mx) == 32 and len(us) == 51
    assert set(states["country_code"]) == {"MX", "US"}
    assert not states.duplicated(["country_code", "state_code"]).any()
    assert set(mx["currency"]) == {"MXN"} and set(us["currency"]) == {"USD"}

    # MX: codes match the MX GeoJSON, and names match the app's own list
    assert set(mx["state_code"]) == geo_codes(APP / "client/public/mx_states.geojson")
    app_states = dict(
        re.findall(r"\{ code: '([A-Z]{3})', name: '([^']+)' \}", (APP / "shared/states.ts").read_text(encoding="utf-8"))
    )
    assert dict(zip(mx["state_code"], mx["state_name"])) == app_states

    # US: codes and names match the US GeoJSON exactly
    assert set(us["state_code"]) == geo_codes(APP / "client/public/us_states.geojson")
    geo = json.loads((APP / "client/public/us_states.geojson").read_text(encoding="utf-8"))
    geo_names = {f["properties"]["state_code"]: f["properties"]["state_name"] for f in geo["features"]}
    assert dict(zip(us["state_code"], us["state_name"])) == geo_names


def test_us_geojson_is_valid_and_minimal():
    from shapely.geometry import shape

    geo = json.loads((APP / "client/public/us_states.geojson").read_text(encoding="utf-8"))
    assert geo["type"] == "FeatureCollection"
    assert len(geo["features"]) == 51
    for feature in geo["features"]:
        assert set(feature["properties"]) == {"state_code", "state_name"}
        geom = shape(feature["geometry"])
        assert geom.is_valid and not geom.is_empty, feature["properties"]["state_code"]
        # no single polygon may cross the antimeridian (Alaska's Aleutians are split, not wrapped)
        parts = geom.geoms if geom.geom_type == "MultiPolygon" else [geom]
        for part in parts:
            minx, _, maxx, _ = part.bounds
            assert maxx - minx < 180, feature["properties"]["state_code"]
    assert (APP / "client/public/us_states.geojson").stat().st_size < 1_500_000


def test_volume_channel_and_offer_mix_per_country(frames):
    apps = frames["applications"]
    assert apps["app_id"].is_unique
    assert set(apps["country_code"]) == {"MX", "US"}
    assert (apps["country_code"] == "MX").sum() == 200_000
    assert (apps["country_code"] == "US").sum() == 150_000
    targets = {"MX": [0.60, 0.25, 0.15], "US": [0.55, 0.20, 0.25]}
    for country, (store, kiosk, ecom) in targets.items():
        sub = apps[apps["country_code"] == country]
        channel = sub["channel"].value_counts(normalize=True)
        assert abs(channel["Store"] - store) < 0.01, country
        assert abs(channel["Kiosk"] - kiosk) < 0.01, country
        assert abs(channel["E-commerce"] - ecom) < 0.01, country
        offer = sub["offer"].value_counts(normalize=True)
        for code, target in {"A": 0.34, "B": 0.33, "C": 0.33}.items():
            assert abs(offer[code] - target) < 0.01, (country, code)
    dates = pd.to_datetime(apps["app_date"])
    assert dates.min() >= pd.Timestamp(ANCHOR) - pd.Timedelta(days=89)
    assert dates.max() <= pd.Timestamp(ANCHOR)


def test_states_referenced_by_applications_exist(frames):
    states = frames["states"]
    keys = set(zip(states["country_code"], states["state_code"]))
    apps = frames["applications"]
    used = set(zip(apps["country_code"], apps["state_code"]))
    assert used <= keys
    assert keys == used  # every state gets applications


def test_take_rates_and_money_per_country(frames):
    apps = frames["applications"]
    loans = frames["loan_outcomes"]
    for country, take_a in {"MX": 0.50, "US": 0.45}.items():
        sub = apps[apps["country_code"] == country]
        take = sub.groupby("offer")["accepted"].mean()
        assert abs(take["A"] - take_a) < 0.01, country
        assert abs(take["B"] - (take_a + 0.07)) < 0.01, country
        assert abs(take["C"] - (take_a + 0.04)) < 0.01, country
        assert sub.loc[~sub["accepted"], "finance_amount_lc"].isna().all()
        assert sub.loc[sub["accepted"], "finance_amount_lc"].notna().all()
        accepted_ids = set(sub.loc[sub["accepted"], "app_id"])
        assert set(loans.loc[loans["app_id"].isin(sub["app_id"]), "app_id"]) == accepted_ids
    assert loans["app_id"].is_unique

    # Money scale: MXN around 4,500 financed, USD around 450
    mx_finance = apps.loc[(apps["country_code"] == "MX") & apps["accepted"], "finance_amount_lc"].mean()
    us_finance = apps.loc[(apps["country_code"] == "US") & apps["accepted"], "finance_amount_lc"].mean()
    assert 4300 < mx_finance < 4700
    assert 430 < us_finance < 470

    # US VGM: good loan around +160, default around -300 (per the spec)
    us_ids = set(apps.loc[apps["country_code"] == "US", "app_id"])
    us_vgm = loans.loc[loans["app_id"].isin(us_ids), "vgm_lc"].astype(float)
    assert 140 < us_vgm[us_vgm > 0].median() < 180
    assert -320 < us_vgm[us_vgm < 0].median() < -280
    # US FPD15 baseline (Offer A, the control) around 7% of accepted loans
    us_a_ids = set(apps.loc[(apps["country_code"] == "US") & (apps["offer"] == "A"), "app_id"])
    us_fpd_a = loans.loc[loans["app_id"].isin(us_a_ids), "fpd15"].mean()
    assert 0.06 < us_fpd_a < 0.08


def test_planted_kiosk_effect_is_present_per_country(frames):
    apps = frames["applications"].merge(frames["loan_outcomes"], on="app_id", how="inner")

    def fpd(country, state, offer, channel):
        sub = apps[
            (apps.country_code == country) & (apps.state_code == state) & (apps.offer == offer) & (apps.channel == channel)
        ]
        return sub["fpd15"].mean()

    # MX: Jalisco and Nuevo León, B on Kiosk ~ 23% vs B on Store ~ 13%
    for state in MX_PLANTED_C:
        assert fpd("MX", state, "B", "Kiosk") - fpd("MX", state, "B", "Store") > 0.07, state
    # US: Texas and Florida, B on Kiosk +10 pp. Pooled over both states (FL alone is a small sample).
    for state in US_PLANTED_C:
        assert fpd("US", state, "B", "Kiosk") - fpd("US", state, "B", "Store") > 0.05, state
    pooled = apps[(apps.country_code == "US") & apps.state_code.isin(US_PLANTED_C) & (apps.offer == "B")]
    gap = pooled.loc[pooled.channel == "Kiosk", "fpd15"].mean() - pooled.loc[pooled.channel == "Store", "fpd15"].mean()
    assert gap > 0.07, gap
    # Outside the planted states the kiosk gap is ~0
    assert abs(fpd("MX", "CMX", "B", "Kiosk") - fpd("MX", "CMX", "B", "Store")) < 0.05
    assert abs(fpd("US", "CA", "B", "Kiosk") - fpd("US", "CA", "B", "Store")) < 0.05


def test_mx_rows_are_pinned(frames):
    """Regression pin: MX data is the same as the single-country generator produced (seed 42)."""
    apps = frames["applications"]
    loans = frames["loan_outcomes"]
    mx = apps[apps["country_code"] == "MX"]
    mx_loans = loans[loans["app_id"].isin(mx["app_id"])]
    assert len(mx) == 200_000
    assert int(mx["accepted"].sum()) == 107_069
    assert round(float(mx["finance_amount_lc"].sum()), 2) == 482_375_279.26
    assert len(mx_loans) == 107_069
    assert int(mx_loans["fpd15"].sum()) == 12_349
    assert round(float(mx_loans["vgm_lc"].astype(float).sum()), 2) == 122_224_195.78


def test_mx_does_not_depend_on_us_size():
    small_us = GEN["build_frames"](seed=42, anchor=ANCHOR, n_apps=5_000, n_apps_us=1_000)
    big_us = GEN["build_frames"](seed=42, anchor=ANCHOR, n_apps=5_000, n_apps_us=3_000)
    a = small_us["applications"]
    b = big_us["applications"]
    pd.testing.assert_frame_equal(
        a[a["country_code"] == "MX"].reset_index(drop=True), b[b["country_code"] == "MX"].reset_index(drop=True)
    )


def test_seed_is_reproducible():
    a = GEN["build_frames"](seed=42, anchor=ANCHOR, n_apps=5_000, n_apps_us=3_000)["applications"]
    b = GEN["build_frames"](seed=42, anchor=ANCHOR, n_apps=5_000, n_apps_us=3_000)["applications"]
    pd.testing.assert_frame_equal(a, b)


# ---------- bandit math ----------


def test_totals_and_bounds_for_249_rows(recs):
    assert len(recs) == 249
    assert (recs["country_code"] == "MX").sum() == 96
    assert (recs["country_code"] == "US").sum() == 153
    for (country, state), g in recs.groupby(["country_code", "state_code"]):
        key = f"{country}/{state}"
        assert g["recommended_pct"].sum() == 100, key
        assert (g["recommended_pct"] >= 10).all() and (g["recommended_pct"] <= 80).all(), key
        assert abs(g["p_best"].sum() - 1.0) < 1e-9, key
        # recommended_pct is 10 + 70 p_best within rounding (largest remainder moves by at most 1)
        expected = 10 + 70 * g.set_index("offer").loc[["A", "B", "C"], "p_best"].to_numpy()
        actual = g.set_index("offer").loc[["A", "B", "C"], "recommended_pct"].to_numpy()
        assert np.all(np.abs(actual - expected) < 1.0 + 1e-9), key
        assert g["is_winner"].sum() == 1, key
        assert g.loc[g["is_winner"], "offer"].iloc[0] == g.loc[g["p_best"].idxmax(), "offer"], key


def test_planted_story_mx(recs):
    winners = winners_of(recs, "MX")
    for state in MX_PLANTED_C:
        assert winners[state] == "C", (state, winners[state])
    for state in MX_SOUTH_B:
        assert winners[state] == "B", (state, winners[state])
    assert len(set(winners.values())) >= 3, set(winners.values())
    counts = pd.Series(winners).value_counts().to_dict()
    assert counts.get("C", 0) > counts.get("A", 0) > 0


def test_planted_story_us(recs):
    winners = winners_of(recs, "US")
    w = recs[recs["is_winner"] & (recs["country_code"] == "US")].set_index("state_code")
    for state in US_PLANTED_C:
        assert winners[state] == "C", (state, winners[state])
        assert w.loc[state, "p_best"] > 0.8, state
    for state in US_MIDWEST_B:
        assert winners[state] == "B", (state, winners[state])
        assert w.loc[state, "p_best"] > 0.8, state
    rest = {s: o for s, o in winners.items() if s not in US_PLANTED_C + US_MIDWEST_B}
    assert set(rest.values()) <= {"A", "C"}, rest
    assert {"A", "C"} <= set(rest.values())
    assert len(set(winners.values())) >= 3, set(winners.values())


def test_recommendation_rounding_examples():
    split = BANDIT["recommended_split"]
    assert split([1.0, 0.0, 0.0]) == [80, 10, 10]
    assert sum(split([1 / 3, 1 / 3, 1 / 3])) == 100
    for p in ([0.2, 0.3, 0.5], [0.123, 0.456, 0.421], [0.0001, 0.9998, 0.0001]):
        out = split(p)
        assert sum(out) == 100
        assert all(10 <= x <= 80 for x in out)
        assert all(abs(x - (10 + 70 * pi)) < 1 for x, pi in zip(out, p))


def test_run_micros_is_exact_and_round_trips_app_precision():
    import calendar

    run = datetime(2026, 12, 8, 2, 0, 0, 123456, tzinfo=timezone.utc)
    us = BANDIT["run_micros"](run)
    expected = calendar.timegm((2026, 12, 8, 2, 0, 0)) * 1_000_000 + 123456  # independent of run_micros
    assert us == expected
    assert isinstance(us, int)
    # The app compares source_run_ts (ISO, millisecond) with Date.parse(), and the server's run
    # timestamp is unix_micros // 1000 ms. So the ms of the stored micros must match what the app sends.
    ms = us // 1000
    assert ms == calendar.timegm((2026, 12, 8, 2, 0, 0)) * 1000 + 123
    with pytest.raises(ValueError):
        BANDIT["run_micros"](datetime(2026, 12, 8, 2, 0, 0))


def test_pooling_stays_within_country(frames, stats):
    """The weak prior is the national mean per offer within each country. Never across countries."""
    us_only = stats[stats["country_code"] == "US"]
    mx_only = stats[stats["country_code"] == "MX"]

    # Prior for US depends only on US rows, and for MX only on MX rows
    prior_all = BANDIT["national_prior"](stats).set_index(["country_code", "offer"])
    prior_us = BANDIT["national_prior"](us_only).set_index(["country_code", "offer"])
    prior_mx = BANDIT["national_prior"](mx_only).set_index(["country_code", "offer"])
    for offer in ("A", "B", "C"):
        assert np.isclose(prior_all.loc[("US", offer), "prior_mean"], prior_us.loc[("US", offer), "prior_mean"], rtol=1e-12)
        assert np.isclose(prior_all.loc[("MX", offer), "prior_mean"], prior_mx.loc[("MX", offer), "prior_mean"], rtol=1e-12)

    # The alternative (pooling across countries) would be far off: MXN is ~10x USD
    pooled_us_a = stats.loc[stats["offer"] == "A", "sum_reward"].sum() / stats.loc[stats["offer"] == "A", "n_apps"].sum()
    assert abs(pooled_us_a - prior_us.loc[("US", "A"), "prior_mean"]) > 100

    # Posterior for each country is identical whether or not the other country is present
    post_all = BANDIT["posterior"](stats).set_index(["country_code", "state_code", "offer"])
    post_us = BANDIT["posterior"](us_only).set_index(["country_code", "state_code", "offer"])
    post_mx = BANDIT["posterior"](mx_only).set_index(["country_code", "state_code", "offer"])
    for col in ("post_mean", "post_sd"):
        assert np.allclose(post_all.loc["US", col].sort_index(), post_us[col].sort_index(), rtol=1e-12, atol=0)
        assert np.allclose(post_all.loc["MX", col].sort_index(), post_mx[col].sort_index(), rtol=1e-12, atol=0)


def test_changing_mx_money_does_not_move_us(stats):
    """Scale all MX rewards by 100. US posteriors and US winners must not change."""
    shifted = stats.copy()
    mx = shifted["country_code"] == "MX"
    shifted.loc[mx, "sum_reward"] = shifted.loc[mx, "sum_reward"] * 100
    shifted.loc[mx, "sum_sq_reward"] = shifted.loc[mx, "sum_sq_reward"] * 100 * 100
    base = BANDIT["posterior"](stats).set_index(["country_code", "state_code", "offer"])
    moved = BANDIT["posterior"](shifted).set_index(["country_code", "state_code", "offer"])
    assert np.allclose(base.loc["US", "post_mean"].sort_index(), moved.loc["US", "post_mean"].sort_index(), rtol=1e-12, atol=0)
    assert np.allclose(base.loc["US", "post_sd"].sort_index(), moved.loc["US", "post_sd"].sort_index(), rtol=1e-12, atol=0)


def test_offers_must_be_complete_per_country_and_state(stats):
    broken = stats[~((stats["country_code"] == "US") & (stats["state_code"] == "TX") & (stats["offer"] == "C"))]
    with pytest.raises(ValueError):
        BANDIT["compute_recommendations"](broken)


def test_stats_sql_matches_pandas_on_duckdb(frames, stats):
    duckdb = pytest.importorskip("duckdb")
    con = duckdb.connect()
    apps = frames["applications"].copy()
    # Spark stores app_date as DATE; the generator emits ISO strings. Cast the same way the notebook does.
    apps["app_date"] = pd.to_datetime(apps["app_date"]).dt.date
    con.register("applications", apps)
    con.register("loan_outcomes", frames["loan_outcomes"])
    sql_out = con.execute(BANDIT["stats_sql"]("applications", "loan_outcomes", CUTOFF.isoformat())).df()
    key = ["country_code", "state_code", "offer"]
    merged = sql_out.merge(stats, on=key, suffixes=("_sql", "_pd"))
    assert len(merged) == len(stats) == 96 + 153
    for col in ["n_apps", "n_accepted", "n_fpd"]:
        assert (merged[f"{col}_sql"] == merged[f"{col}_pd"]).all(), col
    for col in ["sum_reward", "sum_sq_reward"]:
        assert np.allclose(merged[f"{col}_sql"], merged[f"{col}_pd"], rtol=1e-9), col


def test_posterior_fpd_and_take_are_sane(recs):
    jal = recs[(recs.country_code == "MX") & (recs.state_code == "JAL")].set_index("offer")
    assert jal.loc["B", "fpd15_rate"] > jal.loc["A", "fpd15_rate"] + 0.05
    assert jal.loc["B", "take_rate"] > jal.loc["A", "take_rate"]
    tx = recs[(recs.country_code == "US") & (recs.state_code == "TX")].set_index("offer")
    assert tx.loc["B", "take_rate"] > tx.loc["A", "take_rate"]
    assert recs["fpd15_rate"].notna().all()


def test_print_summary(recs, capsys):
    """Not an assertion: prints the per-country winners for the report (run pytest -s)."""
    w = recs[recs["is_winner"]].sort_values(["country_code", "state_code"])
    print(w[["country_code", "state_code", "offer", "p_best", "recommended_pct"]].to_string(index=False))
