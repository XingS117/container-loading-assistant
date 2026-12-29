from typing import Literal

from pydantic import Field, model_validator

from .models import PackRequest, Placement, SolutionMetrics, ValidationResult, Zone, LayoutDiagnostics, UnloadedCargoReason
from .solution_selection import explain_unloaded
from .layout_diagnostics import diagnose_layout
from .packing import _compute_zones, _metrics
from .validator import validate_solution
from .loading_sequence import regenerate_loading_steps


class LayoutReviewRequest(PackRequest):
    placements: list[Placement] = Field(max_length=5000)
    solution_profile: Literal["high_fill", "stable", "easy"] | None = None

    @model_validator(mode="after")
    def unique_placement_ids(self):
        if len({p.id for p in self.placements}) != len(self.placements):
            raise ValueError("布局中的货物标识不能重复")
        return self


class LayoutReview(ValidationResult):
    metrics: SolutionMetrics | None = None
    zones: list[Zone] = Field(default_factory=list)
    placements: list[Placement] = Field(default_factory=list)
    diagnostics: LayoutDiagnostics | None = None
    unloaded_reasons: list[UnloadedCargoReason] = Field(default_factory=list)


def review_layout(request: LayoutReviewRequest) -> LayoutReview:
    validation = validate_solution(
        request.container, request.cargo_items, request.placements,
        item_gap_mm=request.item_gap_mm,
        door_buffer_mm=request.door_buffer_mm,
        force_door_buffer=request.force_door_buffer,
    )
    placements = (
        regenerate_loading_steps(request.placements, request.solution_profile, request.cargo_items if request.solution_profile else None)
        if validation.valid
        else []
    )
    return LayoutReview(
        **validation.model_dump(),
        metrics=_metrics(request, placements) if validation.valid else None,
        zones=_compute_zones(request, placements) if validation.valid else [],
        placements=placements,
        diagnostics=diagnose_layout(request, placements) if validation.valid else None,
        unloaded_reasons=explain_unloaded(request, placements, manual=True) if validation.valid else [],
    )
