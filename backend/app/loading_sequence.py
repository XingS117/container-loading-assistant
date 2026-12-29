import heapq
from bisect import bisect_left
from collections import defaultdict

from .models import CargoSpec, Placement
from .validator import _base_intersection_area, _blocks_door


MAX_ACCESS_PIECES = 200


def unload_dependencies(placements: list[Placement], cargo_items: list[CargoSpec]):
    """Single-door, straight-line removal, overlaid with specified unloading batches."""
    if len(placements) > MAX_ACCESS_PIECES:
        return None
    orders = {cargo.id: cargo.unload_order for cargo in cargo_items}
    predecessors = [set() for _ in placements]
    successors = [set() for _ in placements]
    for index, piece in enumerate(placements):
        for other_index, other in enumerate(placements):
            if (other.z_mm >= piece.z_mm + piece.height_mm and _base_intersection_area(piece, other)
                    or _blocks_door(piece, other)):
                predecessors[index].add(other_index)
                successors[other_index].add(index)
    batches = defaultdict(int)
    for piece in placements:
        if orders[piece.cargo_id]:
            batches[orders[piece.cargo_id]] += 1
    batch_queue = sorted(batches, reverse=True)

    def priority(index):
        piece = placements[index]
        return orders[piece.cargo_id], -piece.x_mm, -piece.z_mm, piece.y_mm, piece.id, index

    waiting = [len(items) for items in predecessors]
    ready = [priority(index) for index, count in enumerate(waiting) if count == 0]
    heapq.heapify(ready)
    order = []
    while ready:
        batch, *_, index = heapq.heappop(ready)
        if batch and batch != batch_queue[-1]:
            break
        order.append(index)
        if batch:
            batches[batch] -= 1
            if not batches[batch]:
                batch_queue.pop()
        for blocked in successors[index]:
            waiting[blocked] -= 1
            if waiting[blocked] == 0:
                heapq.heappush(ready, priority(blocked))
    return (order, predecessors) if len(order) == len(placements) else None


def regenerate_loading_steps(
    placements: list[Placement],
    profile: str | None = None,
    cargo_items: list[CargoSpec] | None = None,
) -> list[Placement]:
    """Order a validated layout by support dependencies, then cabinet depth."""
    tops: dict[int, list[int]] = defaultdict(list)
    for index, placed in enumerate(placements):
        tops[placed.z_mm + placed.height_mm].append(index)
    for indexes in tops.values():
        indexes.sort(key=lambda index: placements[index].x_mm)
    remaining = [0] * len(placements)
    above: dict[int, list[int]] = defaultdict(list)
    for index, placed in enumerate(placements):
        indexes = tops[placed.z_mm]
        stop = bisect_left(indexes, placed.x_mm + placed.length_mm, key=lambda support: placements[support].x_mm)
        for offset in range(stop):
            support = indexes[offset]
            if _base_intersection_area(placed, placements[support]) > 0:
                remaining[index] += 1
                above[support].append(index)

    def priority(index: int) -> tuple:
        p = placements[index]
        return p.x_mm, p.z_mm, p.y_mm, p.cargo_id, p.id, index

    access = unload_dependencies(placements, cargo_items) if cargo_items is not None else None
    load_rank = {index: rank for rank, index in enumerate(reversed(access[0]))} if access else {}
    def sort_key(index):
        return load_rank.get(index, 0), *priority(index)

    ready = [sort_key(i) for i, count in enumerate(remaining) if count == 0]
    heapq.heapify(ready)
    steps: dict[int, int] = {}
    group_steps: dict[tuple, int] = {}
    levels = [0] * len(placements)
    minimum_steps = [1] * len(placements)
    step = 0
    while ready:
        index = heapq.heappop(ready)[-1]
        p = placements[index]
        if profile == "high_fill":
            group = (p.x_mm, p.z_mm)
        elif profile in {"stable", "easy"}:
            # 同一 SKU 按支撑层级分组，保证上层货物所在步骤晚于其底层。
            group = (p.cargo_id, levels[index])
        else:
            group = (p.x_mm, p.z_mm, p.cargo_id)
        if group_steps.get(group, 0) < minimum_steps[index]:
            step += 1
            group_steps[group] = step
        steps[index] = group_steps[group]
        if access:
            for doorward in access[1][index]:
                minimum_steps[doorward] = max(minimum_steps[doorward], steps[index])
        for upper in above[index]:
            levels[upper] = max(levels[upper], levels[index] + 1)
            minimum_steps[upper] = max(minimum_steps[upper], steps[index] + 1)
            remaining[upper] -= 1
            if remaining[upper] == 0:
                heapq.heappush(ready, sort_key(upper))
    # Preserve array order and identities for editor selections and undo history.
    return [p.model_copy(update={"step": steps[i]}) for i, p in enumerate(placements)]
