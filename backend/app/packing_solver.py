"""Combine validated legacy and three-dimensional packing candidates."""

import hashlib
import json
from collections import Counter
from time import monotonic

from rectpack import MaxRectsBssf

from .fixed_regions import FloorRect, subtract_rect
from .models import PackRequest, PackResponse, Placement
from .packing import (
    PROFILE_NAMES,
    PackingFailure,
    _build_stack_units,
    _build_solution,
    _check_packing_budget,
    _expand_stacks,
    _layout_quality,
    _merge_pallet_cartons,
    _pack_order_with_orientation_search,
    _pack_units_in_regions,
    _packing_deadline,
    _packing_incumbent,
    _placements_signature,
    _request_for_profile,
    _retain_incumbent,
    _select_payload_units,
    _validate_request_layout,
)
from .solution_selection import Candidate, pareto_dominates
from .spatial_search import MAX_SEARCH_PIECES, available_cuboid, spatial_candidates


def _response(request, solutions):
    request_json = json.dumps(request.model_dump(mode='json'), sort_keys=True)
    request_id = hashlib.sha256(request_json.encode()).hexdigest()[:12]
    return PackResponse(request_id=request_id, solutions=solutions)


def shared_profile_response(request: PackRequest, pieces: list[Placement]) -> PackResponse:
    return _response(request, [_build_solution(request, [], profile, fixed_placements=pieces) for profile in PROFILE_NAMES])


def enforce_easy_limit(request: PackRequest, response: PackResponse) -> PackResponse:
    high, _, easy = response.solutions
    if (any(quantity > high.loaded_counts[cargo_id] for cargo_id, quantity in easy.loaded_counts.items())
            or high.metrics.loaded_pieces - easy.metrics.loaded_pieces > request.easy_max_unloaded):
        response.solutions[2] = _build_solution(request, [], 'easy', fixed_placements=high.placements)
    return response


def _locked_floor_layout(request: PackRequest) -> PackResponse:
    locked = request.locked_placements
    locked_counts = Counter(piece.cargo_id for piece in locked)
    remaining = {item.id: item.quantity - locked_counts[item.id] for item in request.cargo_items}
    if not any(remaining.values()):
        return shared_profile_response(request, locked)

    bounds = available_cuboid(request)
    regions = [FloorRect(bounds.x, bounds.y, bounds.end_x - bounds.x, bounds.end_y - bounds.y)] if bounds.end_x > bounds.x else []
    gap = request.item_gap_mm
    for piece in locked:
        _check_packing_budget()
        obstacle = FloorRect(piece.x_mm - gap, piece.y_mm - gap, piece.length_mm + 2 * gap, piece.width_mm + 2 * gap)
        regions = [part for region in regions for part in subtract_rect(region, obstacle)]
        if not regions:
            break
    payload = request.container.max_payload_g - sum(piece.weight_g for piece in locked)
    reduced = request.model_copy(update={'container': request.container.model_copy(update={'max_payload_g': payload})})

    def candidates(profile, counts, orders):
        profile_request = _request_for_profile(reduced, profile)
        units = _build_stack_units(profile_request, counts, 'stable' if profile == 'stable' else 'high_fill')
        if profile == 'high_fill':
            units = _select_payload_units(profile_request, units, 'volume')
        merged = _merge_pallet_cartons(profile_request, units)
        return [_pack_units_in_regions(profile_request, merged, MaxRectsBssf, order, regions) for order in orders]

    high_candidates = candidates('high_fill', remaining, ('volume', 'footprint'))
    high_candidates.sort(key=lambda stacks: -len(_expand_stacks(request, stacks, 'high_fill')))
    high = None
    for stacks in high_candidates:
        try:
            high = _build_solution(request, stacks, 'high_fill', fixed_placements=locked)
            break
        except PackingFailure as failure:
            if failure.code != 'LAYOUT_NOT_FEASIBLE':
                raise
    if high is None:
        high = _build_solution(request, [], 'high_fill', fixed_placements=locked)
    _retain_incumbent(high.placements)
    selected = {cargo_id: count - locked_counts[cargo_id] for cargo_id, count in high.loaded_counts.items()}
    solutions = [high]
    for profile, orders in (('stable', ('weight', 'volume')), ('easy', ('sku', 'lightweight'))):
        alternative = None
        for stacks in candidates(profile, selected, orders):
            counts = Counter(piece.cargo_id for piece in _expand_stacks(request, stacks, profile))
            if counts != Counter(selected):
                continue
            try:
                alternative = _build_solution(request, stacks, profile, fixed_placements=locked)
                break
            except PackingFailure as failure:
                if failure.code != 'LAYOUT_NOT_FEASIBLE':
                    raise
        solutions.append(alternative or _build_solution(request, [], profile, fixed_placements=high.placements))
    return _response(request, solutions)


def _geometry(request, candidate):
    quality = _layout_quality(request, candidate.pieces)
    return (
        candidate.door_shortfall,
        max(0, quality.upper_count - quality.floor_count),
        quality.floor_x_components,
        100 - quality.floor_coverage_pct,
        quality.floor_largest_transverse_gap_mm,
        quality.floor_bbox_void_pct,
        quality.upper_components,
        quality.upper_isolated_count,
    )


def _operational_cost(candidate, solution):
    ordered = sorted(solution.placements, key=lambda piece: (piece.step, piece.x_mm, piece.z_mm, piece.y_mm))
    switches = sum(first.cargo_id != second.cargo_id for first, second in zip(ordered, ordered[1:]))
    return (solution.metrics.loading_steps, switches, candidate.lift_distance, candidate.handling_distance)


def search_layouts(request: PackRequest) -> PackResponse:
    requested_pieces = sum(item.quantity for item in request.cargo_items)
    ordered_pallets = all(item.kind == 'pallet' for item in request.cargo_items)
    baseline = None
    error = None
    try:
        baseline = (_locked_floor_layout(request) if request.locked_placements
                    else _pack_order_with_orientation_search(request))
    except PackingFailure as failure:
        if failure.code not in {'LAYOUT_NOT_FEASIBLE', 'MUST_LOAD_UNSATISFIED'}:
            raise
        error = failure

    if baseline is not None:
        baseline = enforce_easy_limit(request, baseline)
        saved = _packing_incumbent.get()
        if saved and len(saved) > baseline.solutions[0].metrics.loaded_pieces:
            baseline = shared_profile_response(request, saved)
        if ordered_pallets and baseline.solutions[0].metrics.loaded_pieces == requested_pieces:
            return baseline
    if requested_pieces > MAX_SEARCH_PIECES:
        if baseline is None:
            raise error
        return baseline

    incumbent = baseline.solutions[0].placements if baseline else request.locked_placements
    original = Candidate.measure(request, incumbent) if baseline else None
    candidates = []
    signatures = {_placements_signature(incumbent)} if baseline else set()
    deadline = min(monotonic() + 1.4, _packing_deadline.get() or float('inf'))
    for pieces in spatial_candidates(request, incumbent, deadline):
        signature = _placements_signature(pieces)
        if signature in signatures:
            continue
        signatures.add(signature)
        if _validate_request_layout(request, pieces).valid:
            candidates.append(Candidate.measure(request, pieces))
            _retain_incumbent(pieces)
    if not candidates:
        if baseline is None:
            raise error
        return baseline

    high = max(candidates, key=lambda candidate: (candidate.capacity, -candidate.door_shortfall, -candidate.lift_distance))
    replace_high = original is None or high.capacity > original.capacity
    if not replace_high and not ordered_pallets:
        original_geometry = _geometry(request, original)
        better_geometry = [candidate for candidate in candidates if candidate.counts == original.counts
                           and pareto_dominates(_geometry(request, candidate), original_geometry)]
        if better_geometry:
            high = min(better_geometry, key=lambda candidate: _geometry(request, candidate))
            replace_high = True
    if not replace_high:
        high = original

    matching = [candidate for candidate in candidates if candidate.counts == high.counts]
    if replace_high:
        previous = [solution for solution in (baseline.solutions if baseline else [])
                    if solution.loaded_counts == {item.id: high.counts[item.id] for item in request.cargo_items}]
        matching.extend(Candidate.measure(request, solution.placements) for solution in previous)
        stable = min(matching + [high], key=lambda candidate: candidate.balance)
        high_solution = _build_solution(request, [], 'high_fill', fixed_placements=high.pieces)
        stable_solution = _build_solution(request, [], 'stable', fixed_placements=stable.pieces)
        easy_candidates = [(candidate, _build_solution(request, [], 'easy', fixed_placements=candidate.pieces))
                           for candidate in matching]
        default_candidate, easy_solution = min(easy_candidates, key=lambda pair: _operational_cost(*pair))
        if baseline and request.easy_max_unloaded:
            previous_easy = baseline.solutions[2]
            drop = len(high.pieces) - previous_easy.metrics.loaded_pieces
            within_set = all(count <= high.counts[cargo_id] for cargo_id, count in previous_easy.loaded_counts.items())
            if (0 < drop <= request.easy_max_unloaded and within_set
                    and previous_easy.metrics.cargo_zones < easy_solution.metrics.cargo_zones):
                alternative = Candidate.measure(request, previous_easy.placements)
                if pareto_dominates(_operational_cost(alternative, previous_easy), _operational_cost(default_candidate, easy_solution)):
                    easy_solution = _build_solution(request, [], 'easy', fixed_placements=previous_easy.placements)
                    easy_solution.warnings.append(f'易操作方案少装 {drop} 件换取连续分区')
                    easy_solution.cons.append(f'为减少操作货区，少装 {drop} 件')
        return _response(request, [high_solution, stable_solution, easy_solution])

    stable_solution = baseline.solutions[1]
    stable = Candidate.measure(request, stable_solution.placements)
    stable_geometry = _geometry(request, stable)
    eligible = [candidate for candidate in matching if pareto_dominates(
        (candidate.imbalance_x, candidate.imbalance_y, candidate.height_ratio, candidate.section_imbalance),
        (stable.imbalance_x, stable.imbalance_y, stable.height_ratio, stable.section_imbalance),
    ) and all(current <= prior for current, prior in zip(_geometry(request, candidate), stable_geometry))]
    if eligible and not ordered_pallets:
        better = min(eligible, key=lambda candidate: candidate.balance)
        baseline.solutions[1] = _build_solution(request, [], 'stable', fixed_placements=better.pieces)
    if not ordered_pallets and baseline.solutions[2].loaded_counts == baseline.solutions[0].loaded_counts:
        easy_solution = baseline.solutions[2]
        easy = Candidate.measure(request, easy_solution.placements)
        easy_geometry = _geometry(request, easy)
        easy_cost = _operational_cost(easy, easy_solution)
        for candidate in matching:
            if any(current > prior for current, prior in zip(_geometry(request, candidate), easy_geometry)):
                continue
            other = _build_solution(request, [], 'easy', fixed_placements=candidate.pieces)
            cost = _operational_cost(candidate, other)
            if pareto_dominates(cost, easy_cost):
                easy_cost = cost
                baseline.solutions[2] = other
    return baseline
