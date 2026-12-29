"""Bounded 3D packing with extreme points and maximal empty cuboids."""

from collections import Counter
from dataclasses import dataclass
from itertools import islice
from time import monotonic

from .models import CargoSpec, Orientation, PackRequest, Placement
from .validator import _base_intersection_area, _blocks_door, _stacking_issues


MAX_SEARCH_PIECES = 120
MAX_SPACES = 96


@dataclass(frozen=True, order=True)
class Cuboid:
    x: int
    y: int
    z: int
    end_x: int
    end_y: int
    end_z: int

    @property
    def volume(self) -> int:
        return (self.end_x - self.x) * (self.end_y - self.y) * (self.end_z - self.z)

    def contains(self, other: 'Cuboid') -> bool:
        return (self.x <= other.x and self.y <= other.y and self.z <= other.z
                and self.end_x >= other.end_x and self.end_y >= other.end_y and self.end_z >= other.end_z)

    def subtract(self, obstacle: 'Cuboid') -> tuple['Cuboid', ...]:
        if (self.end_x <= obstacle.x or obstacle.end_x <= self.x
                or self.end_y <= obstacle.y or obstacle.end_y <= self.y
                or self.end_z <= obstacle.z or obstacle.end_z <= self.z):
            return (self,)
        return tuple(space for space in (
            Cuboid(self.x, self.y, self.z, obstacle.x, self.end_y, self.end_z),
            Cuboid(obstacle.end_x, self.y, self.z, self.end_x, self.end_y, self.end_z),
            Cuboid(self.x, self.y, self.z, self.end_x, obstacle.y, self.end_z),
            Cuboid(self.x, obstacle.end_y, self.z, self.end_x, self.end_y, self.end_z),
            Cuboid(self.x, self.y, self.z, self.end_x, self.end_y, obstacle.z),
            Cuboid(self.x, self.y, obstacle.end_z, self.end_x, self.end_y, self.end_z),
        ) if space.x < space.end_x and space.y < space.end_y and space.z < space.end_z)


def available_cuboid(request: PackRequest) -> Cuboid:
    container = request.container
    clearance = container.clearance_mm
    reserve = request.door_buffer_mm if request.force_door_buffer else 0
    return Cuboid(clearance, clearance, clearance, container.inner_length_mm - clearance - reserve,
                  container.inner_width_mm - clearance, container.inner_height_mm - clearance)


def orientation_options(request: PackRequest, cargo: CargoSpec) -> list[tuple[Orientation, tuple[int, int, int]]]:
    bounds = available_cuboid(request)
    clearance = request.container.clearance_mm
    width = min(bounds.end_y - bounds.y, request.container.door_width_mm - 2 * clearance)
    height = min(bounds.end_z - bounds.z, request.container.door_height_mm - 2 * clearance)
    unique = {}
    for rotation in cargo.allowed_orientations:
        length, breadth, tall = cargo.dimensions_for(rotation)
        if length <= bounds.end_x - bounds.x and breadth <= width and tall <= height:
            unique.setdefault((length, breadth, tall), rotation)
    return [(rotation, dimensions) for dimensions, rotation in unique.items()]


def _cut_spaces(spaces: list[Cuboid], piece: Placement, gap: int) -> list[Cuboid]:
    obstacle = Cuboid(piece.x_mm - gap, piece.y_mm - gap, piece.z_mm,
                      piece.x_mm + piece.length_mm + gap, piece.y_mm + piece.width_mm + gap,
                      piece.z_mm + piece.height_mm)
    fragments = {fragment for space in spaces for fragment in space.subtract(obstacle)}
    maximal = []
    for fragment in sorted(fragments, key=lambda box: (-box.volume, box)):
        if not any(other.contains(fragment) for other in maximal):
            maximal.append(fragment)
            if len(maximal) == MAX_SPACES:
                break
    return maximal


class _SearchLimit(Exception):
    pass


class SpatialSearch:
    def __init__(self, request: PackRequest, deadline: float):
        self.request = request
        self.bounds = available_cuboid(request)
        self.cargo = {cargo.id: cargo for cargo in request.cargo_items}
        self.orientations = {cargo.id: orientation_options(request, cargo) for cargo in request.cargo_items}
        self.deadline = deadline
        self.probes = 0

    def _checkpoint(self):
        self.probes += 1
        if self.probes > 36_000 or monotonic() >= self.deadline:
            raise _SearchLimit

    def _can_insert(self, piece: Placement, placements: list[Placement], above: dict[str, list[Placement]]) -> bool:
        self._checkpoint()
        cargo = self.cargo[piece.cargo_id]
        supporters = []
        on_top = []
        covered = 0
        for other in placements:
            other_cargo = self.cargo[other.cargo_id]
            piece_top = piece.z_mm + piece.height_mm
            other_top = other.z_mm + other.height_mm
            lower, upper = (other, piece) if other_top <= piece.z_mm else (piece, other)
            if piece_top <= other.z_mm or other_top <= piece.z_mm:
                area = _base_intersection_area(piece, other)
                if not area:
                    continue
                if lower is other:
                    supporters.append(other)
                    if other_top == piece.z_mm:
                        covered += area
                else:
                    on_top.append(other)
                lower_batch = self.cargo[lower.cargo_id].unload_order
                if lower_batch and self.cargo[upper.cargo_id].unload_order > lower_batch:
                    return False
            elif cargo.unload_order and other_cargo.unload_order:
                if (other_cargo.unload_order > cargo.unload_order and _blocks_door(piece, other)
                        or cargo.unload_order > other_cargo.unload_order and _blocks_door(other, piece)):
                    return False
        if piece.z_mm != self.bounds.z and covered != piece.length_mm * piece.width_mm:
            return False
        if on_top and next(_stacking_issues(piece, on_top, self.cargo), None):
            return False
        return all(not next(_stacking_issues(support, [*above[support.id], piece], self.cargo), None)
                   for support in supporters)

    def _choices(self, cargo: CargoSpec, index: int, placements: list[Placement], spaces: list[Cuboid], mode: str, limit: int = 1):
        placement_id = f'{cargo.id}-{index}'
        used_ids = {piece.id for piece in placements}
        while placement_id in used_ids:
            placement_id += '-new'
        supported_levels = sorted({self.bounds.z, *(piece.z_mm + piece.height_mm for piece in placements)})
        above = {piece.id: [] for piece in placements}
        for piece in placements:
            above[piece.id] = [other for other in placements if other.z_mm >= piece.z_mm + piece.height_mm
                               and _base_intersection_area(piece, other)]
        trials = {}
        target_end = self.request.container.inner_length_mm - self.request.container.clearance_mm - self.request.door_buffer_mm
        for rotation, (length, width, height) in self.orientations[cargo.id]:
            for space in spaces:
                if space.end_x - space.x < length or space.end_y - space.y < width or space.end_z - space.z < height:
                    continue
                centered_y = max(space.y, min(space.end_y - width, (self.bounds.end_y + self.bounds.y - width) // 2))
                for z in supported_levels:
                    if not space.z <= z <= space.end_z - height:
                        continue
                    for x in (space.x, space.end_x - length):
                        for y in (space.y, space.end_y - width, centered_y):
                            compactness = (space.end_x - space.x - length) + (space.end_y - space.y - width)
                            over_reserve = max(0, x + length - target_end)
                            if mode == 'balance':
                                center_distance = abs(2 * y + width - self.bounds.y - self.bounds.end_y)
                                rank = (z, over_reserve, center_distance, x, compactness, y)
                            elif mode == 'compact':
                                rank = (over_reserve, x + length, z + height, y, compactness)
                            else:
                                rank = (over_reserve, z, x, y, compactness, height)
                            key = (rotation, x, y, z)
                            if key not in trials or rank < trials[key]:
                                trials[key] = rank
        choices = []
        for (rotation, x, y, z), _ in islice(sorted(trials.items(), key=lambda pair: pair[1]), 180):
            length, width, height = cargo.dimensions_for(rotation)
            piece = Placement(id=placement_id, cargo_id=cargo.id, instance_index=index, x_mm=x, y_mm=y, z_mm=z,
                              length_mm=length, width_mm=width, height_mm=height, rotation=rotation, weight_g=cargo.weight_g, step=1)
            if self._can_insert(piece, placements, above):
                choices.append(piece)
                if len(choices) == limit:
                    break
        return choices

    def _remaining(self, seed, counts):
        reserved = {(piece.cargo_id, piece.instance_index) for piece in seed}
        for cargo in self.cargo.values():
            remaining = counts[cargo.id] - sum(cargo_id == cargo.id for cargo_id, _ in reserved)
            for index in islice((index for index in range(cargo.quantity) if (cargo.id, index) not in reserved), max(0, remaining)):
                yield cargo, index

    def fill(self, seed: list[Placement], counts: Counter[str], mode: str) -> list[Placement]:
        placements = list(seed)
        spaces = [self.bounds]
        weight = 0
        gap = self.request.item_gap_mm
        for piece in seed:
            self._checkpoint()
            spaces = _cut_spaces(spaces, piece, gap)
            weight += piece.weight_g
        order = sorted(self._remaining(seed, counts), key=lambda entry: self._priority(entry[0], mode))
        try:
            for _ in range(2):
                pending = []
                for cargo, index in order:
                    self._checkpoint()
                    if weight + cargo.weight_g > self.request.container.max_payload_g:
                        continue
                    choices = self._choices(cargo, index, placements, spaces, mode)
                    if not choices:
                        pending.append((cargo, index))
                        continue
                    piece = choices[0]
                    placements.append(piece)
                    spaces = _cut_spaces(spaces, piece, gap)
                    weight += piece.weight_g
                if not pending or len(pending) == len(order):
                    break
                order = pending
        except _SearchLimit:
            pass
        return placements

    def _priority(self, cargo, mode):
        volume = cargo.length_mm * cargo.width_mm * cargo.height_mm
        batch = -cargo.unload_order
        if mode == 'balance':
            return not cargo.must_load, batch, -cargo.weight_g, -volume, cargo.id
        if mode == 'compact':
            return not cargo.must_load, batch, len(self.orientations[cargo.id]), -volume, cargo.id
        return not cargo.must_load, batch, -volume, -cargo.max_top_load_g, cargo.id

    def small_branch_search(self, seed, counts):
        pending = sorted(self._remaining(seed, counts), key=lambda entry: self._priority(entry[0], 'floor'))
        spaces = [self.bounds]
        for piece in seed:
            spaces = _cut_spaces(spaces, piece, self.request.item_gap_mm)
        best = list(seed)
        branches = 0

        def explore(placed, empty, cursor, weight):
            nonlocal best, branches
            self._checkpoint()
            branches += 1
            if len(placed) > len(best):
                best = placed
            if cursor == len(pending) or branches >= 400 or len(placed) + len(pending) - cursor <= len(best):
                return
            cargo, index = pending[cursor]
            if weight + cargo.weight_g <= self.request.container.max_payload_g:
                for piece in self._choices(cargo, index, placed, empty, 'floor', limit=8):
                    explore(placed + [piece], _cut_spaces(empty, piece, self.request.item_gap_mm), cursor + 1, weight + piece.weight_g)
                    if branches >= 400 or len(best) == len(seed) + len(pending):
                        return
            if not cargo.must_load:
                explore(placed, empty, cursor + 1, weight)

        try:
            explore(list(seed), spaces, 0, sum(piece.weight_g for piece in seed))
        except _SearchLimit:
            pass
        return best


def _neighborhoods(incumbent, locked_ids):
    movable = [piece for piece in incumbent if piece.id not in locked_ids]
    if not movable:
        return
    width = max(2, min(14, len(movable) // 4))
    by_x = sorted(movable, key=lambda piece: piece.x_mm)
    largest_gap = max(range(1, len(by_x)), key=lambda index: by_x[index].x_mm - by_x[index - 1].x_mm, default=0)
    start = max(0, largest_gap - width // 2)
    for region in (by_x[-width:], by_x[start:start + width], sorted(movable, key=lambda piece: (-piece.z_mm, -piece.weight_g))[:width]):
        removed = {piece.id for piece in region}
        for piece in sorted(movable, key=lambda piece: piece.z_mm):
            if any(support.id in removed and support.z_mm + support.height_mm == piece.z_mm
                   and _base_intersection_area(piece, support) for support in movable):
                removed.add(piece.id)
        yield [piece for piece in incumbent if piece.id not in removed]


def spatial_candidates(request: PackRequest, incumbent: list[Placement], deadline: float):
    if sum(cargo.quantity for cargo in request.cargo_items) > MAX_SEARCH_PIECES:
        return
    search = SpatialSearch(request, deadline)
    if search.bounds.end_x <= search.bounds.x:
        return
    counts = Counter({cargo.id: cargo.quantity for cargo in request.cargo_items})
    locked = request.locked_placements
    best_seed = incumbent
    try:
        for mode in ('floor', 'compact', 'balance'):
            pieces = search.fill(locked, counts, mode)
            yield pieces
            if len(pieces) > len(best_seed):
                best_seed = pieces
        if sum(counts.values()) - len(locked) <= 10:
            pieces = search.small_branch_search(locked, counts)
            yield pieces
            if len(pieces) > len(best_seed):
                best_seed = pieces
        if len(best_seed) > len(locked):
            for seed in _neighborhoods(best_seed, {piece.id for piece in locked}):
                yield search.fill(seed, counts, 'compact')
                yield search.fill(seed, Counter(piece.cargo_id for piece in best_seed), 'balance')
    except _SearchLimit:
        return
