"""Cross-language contract parity tests against ``packages/shared/contracts``."""

from __future__ import annotations

import json
from pathlib import Path

from pydantic import ValidationError

from ai_engine.contracts import errors, reading, states

SHARED_CONTRACTS = Path(__file__).resolve().parents[2] / "shared" / "contracts"


def test_canonical_enums_and_error_codes_match() -> None:
    canonical = json.loads((SHARED_CONTRACTS / "canonical.json").read_text(encoding="utf-8"))

    for name, expected in canonical["enums"].items():
        assert getattr(states, name) == expected, f"Mismatch in contracts.states.{name}"

    expected_codes = sorted(canonical["errorCodes"])
    assert sorted(errors.ERROR_CODES.keys()) == expected_codes
    assert sorted(errors.ERROR_CODES.values()) == expected_codes

    expected_report_types = set(canonical["publicReportTypes"]) | set(canonical["internalReportTypes"])
    assert set(states.REPORT_TYPE.values()) == expected_report_types


def test_reading_contract_fixtures_match_pydantic_models() -> None:
    fixtures = json.loads(
        (SHARED_CONTRACTS / "fixtures" / "reading-contract.json").read_text(encoding="utf-8")
    )
    models = {
        "SourceAnchor": reading.SourceAnchor,
        "ReadingDocument": reading.ReadingDocument,
        "ReadingContext": reading.ReadingContext,
        "Annotation": reading.Annotation,
        "ReadingAnswer": reading.ReadingAnswer,
        "ReadingResult": reading.ReadingResult,
    }

    for name, model in models.items():
        suite = fixtures[name]
        for payload in suite["valid"]:
            model.model_validate(payload)
        for payload in suite["invalid"]:
            try:
                model.model_validate(payload)
            except ValidationError:
                continue
            raise AssertionError(f"Expected ValidationError for invalid {name} payload: {payload}")
