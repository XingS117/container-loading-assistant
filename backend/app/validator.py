from __future__ import annotations

from collections import Counter, defaultdict

from .models import (
    CargoSpec,
    ContainerSpec,
    Placement,
    ValidationIssue,
    ValidationResult,
)


def _intersects(a: Placement, b: Placement) -> bool:
    return (
        a.x_mm < b.x_mm + b.length_mm
        and a.x_mm + a.length_mm > b.x_mm
        and a.y_mm < b.y_mm + b.width_mm
        and a.y_mm + a.width_mm > b.y_mm
        and a.z_mm < b.z_mm + b.height_mm
        and a.z_mm + a.height_mm > b.z_mm
    )


def _base_intersection_area(a: Placement, b: Placement) -> int:
    overlap_x = max(
        0,
        min(a.x_mm + a.length_mm, b.x_mm + b.length_mm)
        - max(a.x_mm, b.x_mm),
    )
    overlap_y = max(
        0,
        min(a.y_mm + a.width_mm, b.y_mm + b.width_mm)
        - max(a.y_mm, b.y_mm),
    )
    return overlap_x * overlap_y


def _stacking_issues(support, above, cargo_by_id):
    item = cargo_by_id[support.cargo_id]
    if item.kind == "pallet":
        pallet_above = [other for other in above if cargo_by_id[other.cargo_id].kind == "pallet"]
        if pallet_above and not item.stackable:
            yield "PALLET_STACKING", "整托上方不能叠放整托（请开启该整托的“可叠”选项）", (support.id,)
        if pallet_above:
            spec = (item.length_mm, item.width_mm, item.height_mm, item.weight_g)
            for other in pallet_above:
                upper = cargo_by_id[other.cargo_id]
                if (upper.length_mm, upper.width_mm, upper.height_mm, upper.weight_g) != spec:
                    yield "STACKING_SPEC_MISMATCH", "只有相同规格参数的整托货物才能相互叠放", (support.id, other.id)
            if 1 + len({other.z_mm for other in pallet_above}) > item.max_layers:
                yield "MAX_LAYERS_EXCEEDED", "整托叠放层数超过限制", (support.id,)
        if item.fragile and item.allow_carton_on_top is not True and len(pallet_above) < len(above):
            yield "FRAGILE_PALLET_TOP", "易碎整托顶部未确认可承重，不能放置散箱", (support.id,)
    else:
        if not item.stackable:
            yield "NON_STACKABLE", "不可叠放货物上方存在其他货物", (support.id,)
        if item.fragile:
            yield "FRAGILE_STACKING", "易碎货物上方存在其他货物", (support.id,)
        if 1 + len({other.z_mm for other in above}) > item.max_layers:
            yield "MAX_LAYERS_EXCEEDED", "货物堆叠层数超过限制", (support.id,)
    if sum(other.weight_g for other in above) > item.max_top_load_g:
        yield "TOP_LOAD_EXCEEDED", "货物顶部承重超过限制", (support.id,)


def _blocks_door(deeper: Placement, doorward: Placement) -> bool:
    return (
        doorward.x_mm >= deeper.x_mm + deeper.length_mm
        and deeper.y_mm < doorward.y_mm + doorward.width_mm
        and doorward.y_mm < deeper.y_mm + deeper.width_mm
        and deeper.z_mm < doorward.z_mm + doorward.height_mm
        and doorward.z_mm < deeper.z_mm + deeper.height_mm
    )


def validate_solution(
    container: ContainerSpec,
    cargo_items: list[CargoSpec],
    placements: list[Placement],
    item_gap_mm: int = 0,
    support_coverage_min: float = 1.0,
    overhang_ratio_max: float = 0.0,
    door_buffer_mm: int = 0,
    force_door_buffer: bool = False,
    require_unload_verification: bool = True,
) -> ValidationResult:
    """校验装柜方案。

    ``support_coverage_min`` / ``overhang_ratio_max`` 用于互叠（interstack）方案：
    允许上层货物底面只被下层覆盖一部分（覆盖率阈值），并限制任一边悬挑比例
    （悬挑 ≤ 自身短边 × 该比例）。默认值 1.0 / 0.0 保持"100% 完整支撑、
    不允许悬挑"的严格模式，向后兼容非互叠方案。
    """
    errors: list[ValidationIssue] = []
    cargo_by_id = {item.id: item for item in cargo_items}
    known: list[Placement] = []
    seen_instances: set[tuple[str, int]] = set()
    loaded_counts: Counter[str] = Counter()

    def add(code: str, message: str, *placement_ids: str) -> None:
        errors.append(
            ValidationIssue(
                code=code,
                message=message,
                placement_ids=list(placement_ids),
            )
        )

    c = container.clearance_mm
    for placed in placements:
        item = cargo_by_id.get(placed.cargo_id)
        if item is None:
            add("UNKNOWN_CARGO", "布局引用了不存在的货物", placed.id)
            continue

        instance_key = (placed.cargo_id, placed.instance_index)
        if instance_key in seen_instances:
            add("DUPLICATE_INSTANCE", "同一件货物被重复放置", placed.id)
        seen_instances.add(instance_key)
        if placed.instance_index >= item.quantity:
            add("INSTANCE_OUT_OF_RANGE", "货物序号超过输入数量", placed.id)

        loaded_counts[item.id] += 1
        known.append(placed)

        expected_dims = item.dimensions_for(placed.rotation)
        actual_dims = (placed.length_mm, placed.width_mm, placed.height_mm)
        if placed.rotation not in item.allowed_orientations:
            add("ORIENTATION_NOT_ALLOWED", "货物使用了未允许的朝向", placed.id)
        if actual_dims != expected_dims:
            add("DIMENSIONS_MISMATCH", "布局尺寸与货物朝向不一致", placed.id)
        if placed.weight_g != item.weight_g:
            add("WEIGHT_MISMATCH", "布局重量与货物单重不一致", placed.id)

        if (
            placed.x_mm < c
            or placed.y_mm < c
            or placed.z_mm < c
            or placed.x_mm + placed.length_mm > container.inner_length_mm - c
            or placed.y_mm + placed.width_mm > container.inner_width_mm - c
            or placed.z_mm + placed.height_mm > container.inner_height_mm - c
        ):
            add("OUT_OF_BOUNDS", "货物超出柜体有效边界", placed.id)

        if (
            placed.width_mm > container.door_width_mm - 2 * c
            or placed.height_mm > container.door_height_mm - 2 * c
        ):
            add("DOOR_FIT", "货物按当前朝向无法通过柜门", placed.id)
        if (
            force_door_buffer
            and door_buffer_mm > 0
            and placed.x_mm + placed.length_mm
            > container.inner_length_mm - c - door_buffer_mm
        ):
            add(
                "DOOR_BUFFER_VIOLATION",
                f"货物进入必须保留的 {door_buffer_mm}mm 柜门操作空间",
                placed.id,
            )

    above_by_id: dict[str, list[Placement]] = defaultdict(list)
    supporters_by_id: dict[str, list[Placement]] = defaultdict(list)
    ordered_by_x = sorted(known, key=lambda placed: (placed.x_mm, placed.y_mm, placed.z_mm, placed.id))
    for index, first in enumerate(ordered_by_x):
        comparison_limit = first.x_mm + first.length_mm + item_gap_mm
        for other_index in range(index + 1, len(ordered_by_x)):
            second = ordered_by_x[other_index]
            if second.x_mm >= comparison_limit:
                break
            if _intersects(first, second):
                add("OVERLAP", "货物发生空间重叠", first.id, second.id)
                continue
            z_overlaps = (
                first.z_mm < second.z_mm + second.height_mm
                and first.z_mm + first.height_mm > second.z_mm
            )
            if item_gap_mm > 0 and z_overlaps:
                separation_x = max(
                    0,
                    second.x_mm - (first.x_mm + first.length_mm),
                    first.x_mm - (second.x_mm + second.length_mm),
                )
                separation_y = max(
                    0,
                    second.y_mm - (first.y_mm + first.width_mm),
                    first.y_mm - (second.y_mm + second.width_mm),
                )
                if separation_x**2 + separation_y**2 < item_gap_mm**2:
                    add("CLEARANCE_VIOLATION", "同层货物间隙小于设置值", first.id, second.id)

            base_area = _base_intersection_area(first, second)
            if base_area <= 0:
                continue
            first_top = first.z_mm + first.height_mm
            second_top = second.z_mm + second.height_mm
            if second.z_mm >= first_top:
                above_by_id[first.id].append(second)
                if second.z_mm == first_top:
                    supporters_by_id[second.id].append(first)
            elif first.z_mm >= second_top:
                above_by_id[second.id].append(first)
                if first.z_mm == second_top:
                    supporters_by_id[first.id].append(second)

    total_weight = sum(cargo_by_id[p.cargo_id].weight_g for p in known)
    if total_weight > container.max_payload_g:
        add("PAYLOAD_EXCEEDED", "装载总重量超过柜体最大载重")

    for item in cargo_items:
        if item.must_load and loaded_counts[item.id] < item.quantity:
            add("MUST_LOAD_MISSING", f"必装货物 {item.sku} 未全部装入")

    for placed in known:
        if placed.z_mm <= c:
            continue

        supporters = supporters_by_id[placed.id]
        support_area = sum(_base_intersection_area(placed, other) for other in supporters)
        required_area = placed.length_mm * placed.width_mm * support_coverage_min
        if support_area < required_area:
            add("UNSUPPORTED", "高层货物底面未得到完整支撑", placed.id)
            continue
        if overhang_ratio_max <= 0:
            continue
        # 悬挑检查：上层底面超出支撑件并集外接矩形的任一边距离 ≤ 自身短边 × 比例。
        # 拼接平面（多个下层件并集）整体支撑时，只约束"上层超出整体轮廓"的
        # 悬挑量，不限制单个边缘支撑件的局部凸出。
        if not supporters:
            continue
        min_sx = min(support.x_mm for support in supporters)
        max_sx = max(support.x_mm + support.length_mm for support in supporters)
        min_sy = min(support.y_mm for support in supporters)
        max_sy = max(support.y_mm + support.width_mm for support in supporters)
        short_side = min(placed.length_mm, placed.width_mm)
        limit = short_side * overhang_ratio_max
        overhang = max(
            min_sx - placed.x_mm,
            placed.x_mm + placed.length_mm - max_sx,
            min_sy - placed.y_mm,
            placed.y_mm + placed.width_mm - max_sy,
        )
        if overhang > limit:
            add("UNSUPPORTED", "高层货物悬挑超过限制", placed.id)

    for support in known:
        above = above_by_id[support.id]
        if above:
            for code, message, ids in _stacking_issues(support, above, cargo_by_id):
                add(code, message, *ids)

    # 卸货批次必须能从柜门依次取到。上层后卸会压住先卸货物；
    # 柜门方向后卸货物独占同一横向/高度通道时，也会挡住更深的先卸货物。
    unload_conflicts: set[tuple[str, str]] = set()
    for support in known:
        support_item = cargo_by_id[support.cargo_id]
        if support_item.unload_order <= 0:
            continue
        for upper in above_by_id[support.id]:
            upper_item = cargo_by_id[upper.cargo_id]
            if upper_item.unload_order > support_item.unload_order:
                key = (support.id, upper.id)
                if key not in unload_conflicts:
                    unload_conflicts.add(key)
                    add(
                        "UNLOAD_ORDER_CONFLICT",
                        "后卸货物压在先卸货物上方",
                        support.id,
                        upper.id,
                    )

    doorward_first = sorted(
        known,
        key=lambda placed: (
            -placed.x_mm,
            placed.y_mm,
            placed.z_mm,
            placed.id,
        ),
    )
    blockers: list[Placement] = []
    for deeper in doorward_first:
        deeper_item = cargo_by_id[deeper.cargo_id]
        if deeper_item.unload_order > 0:
            for front in blockers:
                if front.x_mm < deeper.x_mm + deeper.length_mm:
                    break
                front_item = cargo_by_id[front.cargo_id]
                if front_item.unload_order <= deeper_item.unload_order:
                    continue
                if _blocks_door(deeper, front):
                    key = (deeper.id, front.id)
                    if key not in unload_conflicts:
                        unload_conflicts.add(key)
                        add(
                            "UNLOAD_ORDER_CONFLICT",
                            "靠柜门的后卸货物挡住了更深的先卸货物",
                            deeper.id,
                            front.id,
                        )
                    break
        blockers.append(deeper)

    if not errors and len({cargo_by_id[piece.cargo_id].unload_order for piece in known} - {0}) > 1:
        from .loading_sequence import MAX_ACCESS_PIECES, unload_dependencies

        if len(known) > MAX_ACCESS_PIECES:
            # 人工复核要求卸货顺序可验证；自动生成允许继续出方案，改由方案警告提示。
            if require_unload_verification:
                add(
                    "UNLOAD_ORDER_UNVERIFIED",
                    f"布局共有 {len(known)} 件，超过 {MAX_ACCESS_PIECES} 件的逐件直线卸货校验范围，卸货顺序未验证",
                )
        elif unload_dependencies(known, cargo_items) is None:
            add("UNLOAD_ORDER_CONFLICT", "货物经支撑或柜门通道形成间接阻挡，无法按指定批次直线卸货")

    return ValidationResult(valid=not errors, errors=errors)
