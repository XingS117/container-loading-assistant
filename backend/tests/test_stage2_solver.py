import json
from pathlib import Path

import pytest

from app.layout_review import LayoutReviewRequest, review_layout
from app.models import PackRequest, Placement
from app.packing import PackingBudgetExceeded, pack_order
from app.validator import validate_solution


def load_case(name):
    path = Path(__file__).parents[1] / 'evaluation' / 'cases' / f'{name}.json'
    return PackRequest.model_validate(json.loads(path.read_text(encoding='utf-8'))['request'])


@pytest.mark.parametrize('name', ['mixed-carton-upper-space', 'mixed-horizontal-orientations', 'locked-upper-space'])
def test_spatial_search_loads_known_feasible_orders(name):
    request = load_case(name)
    requested = {item.id: item.quantity for item in request.cargo_items}
    for solution in pack_order(request, time_budget_seconds=15).solutions:
        assert solution.loaded_counts == requested
        assert not solution.unloaded_reasons
        assert validate_solution(request.container, request.cargo_items, solution.placements, request.item_gap_mm).valid
        assert sum(solution.assessment.diagnostics.longitudinal_section_load_g) == solution.metrics.loaded_weight_g
        if name == 'mixed-horizontal-orientations':
            assert {piece.rotation for piece in solution.placements if piece.cargo_id == 'long'} == {'LWH', 'WLH'}
        if name == 'locked-upper-space':
            locked = request.locked_placements[0]
            placed = next(piece for piece in solution.placements if piece.id == locked.id)
            assert placed.model_dump(exclude={'step'}) == locked.model_dump(exclude={'step'})
            assert all(piece.step > placed.step for piece in solution.placements if piece.cargo_id == 'top')


def test_failed_legacy_search_can_recover_a_must_load_order():
    request = load_case('mixed-carton-upper-space')
    for cargo in request.cargo_items:
        cargo.must_load = True
    assert all(solution.metrics.loaded_pieces == 5 for solution in pack_order(request).solutions)


def test_support_and_unload_sequence_agree_after_review():
    request = load_case('mixed-carton-upper-space')
    solution = pack_order(request).solutions[1]
    assert solution.assessment.diagnostics.unload_sequence[-1] == 'base-0'
    assert solution.assessment.diagnostics.loading_sequence is not None
    review = review_layout(LayoutReviewRequest(**request.model_dump(), placements=solution.placements, solution_profile='stable'))
    assert review.valid
    assert review.placements == solution.placements
    assert review.diagnostics.unload_sequence == solution.assessment.diagnostics.unload_sequence


def test_review_loading_sequence_orders_same_step_door_blockers():
    request = PackRequest.model_validate({
        'container': {
            'id': 'demo', 'name': 'demo', 'inner_length_mm': 1000, 'inner_width_mm': 500,
            'inner_height_mm': 600, 'door_width_mm': 500, 'door_height_mm': 600, 'max_payload_g': 100000,
        },
        'cargo_items': [
            {'id': 'base', 'sku': 'base', 'name': 'base', 'kind': 'carton', 'length_mm': 500,
             'width_mm': 300, 'height_mm': 100, 'weight_g': 10000, 'quantity': 2, 'stackable': True,
             'max_layers': 2, 'max_top_load_g': 10000, 'allowed_orientations': ['LWH', 'LHW']},
            {'id': 'upper', 'sku': 'upper', 'name': 'upper', 'kind': 'carton', 'length_mm': 500,
             'width_mm': 100, 'height_mm': 300, 'weight_g': 5000, 'quantity': 2, 'stackable': False,
             'max_layers': 1, 'max_top_load_g': 10000, 'allowed_orientations': ['LWH', 'LHW']},
        ],
    })
    specs = [
        ('base', 0, 'base-0', 0, 0, 'LHW'), ('base', 1, 'base-1', 500, 0, 'LWH'),
        ('upper', 0, 'upper-0', 0, 300, 'LWH'), ('upper', 1, 'upper-1', 500, 100, 'LWH'),
    ]
    pieces = []
    for cargo_id, instance_index, piece_id, x_mm, z_mm, rotation in specs:
        cargo = next(item for item in request.cargo_items if item.id == cargo_id)
        length_mm, width_mm, height_mm = cargo.dimensions_for(rotation)
        pieces.append(Placement(id=piece_id, cargo_id=cargo_id, instance_index=instance_index, x_mm=x_mm,
                                y_mm=0, z_mm=z_mm, length_mm=length_mm, width_mm=width_mm,
                                height_mm=height_mm, rotation=rotation, weight_g=cargo.weight_g, step=1))
    review = review_layout(LayoutReviewRequest(**request.model_dump(), placements=pieces, solution_profile='stable'))
    assert review.valid
    sequence = review.diagnostics.loading_sequence
    assert sequence is not None
    assert sequence.index('upper-0') < sequence.index('upper-1')
    steps = [next(piece.step for piece in review.placements if piece.id == piece_id) for piece_id in sequence]
    assert steps == sorted(steps)


def test_unspecified_cargo_can_connect_two_conflicting_unload_batches():
    request = load_case('mixed-horizontal-orientations')
    request.container.inner_length_mm = 1600
    cases = [('early', 1, 0, 0, 400), ('middle', 0, 500, 200, 600), ('late', 2, 1000, 600, 400)]
    template = request.cargo_items[0]
    cargo = [template.model_copy(update={'id': name, 'quantity': 1, 'unload_order': batch,
               'length_mm': 500, 'width_mm': width}) for name, batch, _, _, width in cases]
    pieces = [Placement(id=name, cargo_id=name, instance_index=0, x_mm=x, y_mm=y, z_mm=0,
               length_mm=500, width_mm=width, height_mm=600, weight_g=template.weight_g,
               rotation='LWH', step=1) for name, _, x, y, width in cases]
    result = validate_solution(request.container, cargo, pieces)
    assert [issue.code for issue in result.errors] == ['UNLOAD_ORDER_CONFLICT']


def test_over_200_piece_unload_order_is_not_reported_as_verified():
    request = load_case('mixed-horizontal-orientations')
    request.container = request.container.model_copy(update={
        'inner_length_mm': 11000, 'inner_width_mm': 2300, 'door_width_mm': 2300, 'max_payload_g': 30000000,
    })
    template = request.cargo_items[0]
    cases = [('early', 1, 0, 0, 400), ('middle', 0, 500, 200, 600), ('late', 2, 1000, 600, 400)]
    cargo = [template.model_copy(update={
        'id': name, 'sku': name, 'name': name, 'quantity': 1, 'unload_order': batch,
        'length_mm': 500, 'width_mm': width,
    }) for name, batch, _, _, width in cases]
    cargo.append(template.model_copy(update={'id': 'filler', 'sku': 'filler', 'name': 'filler', 'quantity': 198,
                                              'length_mm': 50, 'width_mm': 100}))
    pieces = [Placement(id=name, cargo_id=name, instance_index=0, x_mm=x, y_mm=y, z_mm=0,
                        length_mm=500, width_mm=width, height_mm=600, weight_g=template.weight_g,
                        rotation='LWH', step=1) for name, _, x, y, width in cases]
    pieces += [Placement(id=f'filler-{index}', cargo_id='filler', instance_index=index, x_mm=50 * index,
                         y_mm=2000, z_mm=0, length_mm=50, width_mm=100, height_mm=600,
                         weight_g=template.weight_g, rotation='LWH', step=1) for index in range(198)]
    result = validate_solution(request.container, cargo, pieces)
    assert [issue.code for issue in result.errors] == ['UNLOAD_ORDER_UNVERIFIED']
    assert '卸货顺序未验证' in result.errors[0].message


def test_large_multi_batch_order_still_generates_a_layout_with_warning():
    request = PackRequest.model_validate({
        'container': {
            'id': '40hq', 'name': '40HQ', 'inner_length_mm': 12032, 'inner_width_mm': 2352,
            'inner_height_mm': 2698, 'door_width_mm': 2340, 'door_height_mm': 2585,
            'max_payload_g': 28600000,
        },
        'cargo_items': [
            {'id': name, 'sku': name, 'name': name, 'kind': 'carton', 'length_mm': 600,
             'width_mm': 400, 'height_mm': 400, 'weight_g': 18000, 'quantity': 105,
             'stackable': True, 'max_layers': 5, 'max_top_load_g': 100000,
             'allowed_orientations': ['LWH', 'WLH'], 'unload_order': batch}
            for name, batch in (('early', 1), ('late', 2))
        ],
    })
    response = pack_order(request, time_budget_seconds=20)
    solution = response.solutions[0]
    assert solution.metrics.loaded_pieces > 200
    assert solution.assessment.diagnostics.unload_sequence is None
    assert any('卸货顺序未验证' in warning for warning in solution.warnings)
    strict = validate_solution(request.container, request.cargo_items, solution.placements)
    assert [issue.code for issue in strict.errors] == ['UNLOAD_ORDER_UNVERIFIED']


def test_rejected_extra_piece_has_a_specific_reason_and_count():
    request = load_case('locked-upper-space')
    request.container.max_payload_g = 120000
    for solution in pack_order(request).solutions:
        assert solution.loaded_counts == {'base': 1, 'top': 1}
        reason, = solution.unloaded_reasons
        assert (reason.cargo_id, reason.quantity, reason.code) == ('top', 1, 'PAYLOAD')
        assert '5 kg' in reason.message and '15 kg' in reason.message


def test_timeout_preserves_validated_high_fill_candidate(monkeypatch):
    from app import packing

    request = load_case('mixed-horizontal-orientations')
    previous = pack_order(request).solutions[0].placements

    def interrupt(_request):
        packing._retain_incumbent(previous)
        raise PackingBudgetExceeded

    monkeypatch.setattr(packing, '_pack_order_full', interrupt)
    response = pack_order(request, time_budget_seconds=15)
    assert all(solution.metrics.loaded_pieces == 5 for solution in response.solutions)
    assert all(solution.assessment.status == 'budget_fallback' for solution in response.solutions)
