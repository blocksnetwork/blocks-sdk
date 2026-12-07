"""The task path's ``partId`` rules, applied by the provider to each exchange."""

from __future__ import annotations

from typing import Any, List, Optional, Sequence, Tuple

INVALID_INPUT = "invalid_input"

# (id, required) for each input the card declares.
DeclaredInput = Tuple[str, bool]


def declared_inputs(card: Any) -> List[DeclaredInput]:
    """The card's ``io.inputs``; an empty list checks nothing."""
    io = card.get("io") if isinstance(card, dict) else getattr(card, "io", None)
    inputs = io.get("inputs") if isinstance(io, dict) else getattr(io, "inputs", None)
    declared: List[DeclaredInput] = []
    for item in inputs if isinstance(inputs, list) else []:
        input_id = item.get("id") if isinstance(item, dict) else getattr(item, "id", None)
        required = item.get("required") if isinstance(item, dict) else getattr(item, "required", None)
        if isinstance(input_id, str):
            declared.append((input_id, required is True))
    return declared


def _part_id(part: Any) -> Tuple[bool, Any]:
    if isinstance(part, dict):
        return "partId" in part, part.get("partId")
    value = getattr(part, "part_id", None)
    return value is not None, value


def invalid_input_reason(
    request_parts: Sequence[Any], inputs: Sequence[DeclaredInput]
) -> Optional[str]:
    """``PART_ID_MISSING``, ``PART_ID_DUPLICATE``, ``PART_ID_UNKNOWN`` or
    ``REQUIRED_INPUT_MISSING``; ``None`` when the parts match."""
    if not inputs:
        return None
    declared = {input_id for input_id, _ in inputs}
    seen = set()
    for part in request_parts:
        present, part_id = _part_id(part)
        if not present:
            return "PART_ID_MISSING"
        hashable = isinstance(part_id, (str, int, float, bool))
        if hashable and part_id in seen:
            return "PART_ID_DUPLICATE"
        if hashable:
            seen.add(part_id)
        if not isinstance(part_id, str) or part_id not in declared:
            return "PART_ID_UNKNOWN"
    missing = any(required and input_id not in seen for input_id, required in inputs)
    return "REQUIRED_INPUT_MISSING" if missing else None
