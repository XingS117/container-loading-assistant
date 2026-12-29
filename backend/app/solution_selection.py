"""Evaluate validated layouts against the three public packing goals."""

from collections import Counter
from dataclasses import dataclass

from .models import PackRequest, PackingSolution, Placement, UnloadedCargoReason
from .spatial_search import orientation_options


def longitudinal_load(request: PackRequest, pieces: list[Placement]) -> list[int]:
    length = request.container.inner_length_mm
    boundaries = (0, length // 3, 2 * length // 3, length)
    totals = [0.0, 0.0, 0.0]
    for piece in pieces:
        for index, (start, end) in enumerate(zip(boundaries, boundaries[1:])):
            overlap = max(0, min(end, piece.x_mm + piece.length_mm) - max(start, piece.x_mm))
            totals[index] += piece.weight_g * overlap / piece.length_mm
    first, second = map(round, totals[:2])
    total = sum(piece.weight_g for piece in pieces)
    second = min(second, total - first)
    return [first, second, total - first - second]


@dataclass
class Candidate:
    pieces: list[Placement]
    counts: Counter[str]
    volume: int
    imbalance_x: float
    imbalance_y: float
    height_ratio: float
    section_imbalance: float
    handling_distance: int
    lift_distance: int
    door_shortfall: int

    @classmethod
    def measure(cls, request: PackRequest, pieces: list[Placement]):
        container = request.container
        weight = sum(piece.weight_g for piece in pieces)
        center = [sum((2 * getattr(piece, axis) + getattr(piece, size)) * piece.weight_g for piece in pieces)
                  / (2 * weight) if weight else 0.0
                  for axis, size in (('x_mm', 'length_mm'), ('y_mm', 'width_mm'), ('z_mm', 'height_mm'))]
        sections = longitudinal_load(request, pieces)
        end = max((piece.x_mm + piece.length_mm for piece in pieces), default=0)
        return cls(
            pieces=pieces, counts=Counter(piece.cargo_id for piece in pieces),
            volume=sum(piece.length_mm * piece.width_mm * piece.height_mm for piece in pieces),
            imbalance_x=abs(2 * center[0] / container.inner_length_mm - 1) if weight else 0,
            imbalance_y=abs(2 * center[1] / container.inner_width_mm - 1) if weight else 0,
            height_ratio=center[2] / container.inner_height_mm,
            section_imbalance=(max(sections) - min(sections)) / weight if weight else 0,
            handling_distance=sum(2 * (container.inner_length_mm - piece.x_mm) - piece.length_mm for piece in pieces),
            lift_distance=sum(piece.z_mm - container.clearance_mm for piece in pieces),
            door_shortfall=max(0, request.door_buffer_mm - (container.inner_length_mm - end)),
        )

    @property
    def capacity(self) -> tuple[int, int]:
        return len(self.pieces), self.volume

    @property
    def balance(self) -> tuple[float, ...]:
        return (max(self.imbalance_x, self.imbalance_y), self.imbalance_x + self.imbalance_y,
                self.height_ratio, self.section_imbalance)


def pareto_dominates(first: tuple, second: tuple) -> bool:
    return all(a <= b for a, b in zip(first, second)) and first != second


def recommend(request: PackRequest, solutions: list[PackingSolution]):
    preferred = next(solution for solution in solutions if solution.profile == request.preferred_profile)
    if request.preferred_profile == 'high_fill':
        return preferred.profile, '优先装载量，当前方案装入件数最多，件数相同时优先实际装入体积。'

    def objectives(solution):
        metrics = solution.metrics
        diagnostics = solution.assessment.diagnostics
        stable = (metrics.length_imbalance_pct, metrics.width_imbalance_pct, metrics.center_of_gravity.z_mm,
                  max(diagnostics.longitudinal_section_load_g) - min(diagnostics.longitudinal_section_load_g))
        easy = (metrics.loading_steps, diagnostics.sku_switches, diagnostics.elevated_pieces,
                diagnostics.estimated_handling_distance_m, diagnostics.estimated_lift_distance_m)
        return stable if request.preferred_profile == 'stable' else easy

    comparable = [solution for solution in solutions if solution.loaded_counts == preferred.loaded_counts]
    better = [solution for solution in comparable if pareto_dominates(objectives(solution), objectives(preferred))]
    selected = min(better, key=objectives, default=preferred)
    criteria = '三轴重心和柜长分段载荷' if request.preferred_profile == 'stable' else '步骤、SKU 切换、举升和估算搬运距离'
    if selected is preferred:
        return selected.profile, f'结合当前装入货物与{criteria}，保留所选目标对应的方案。'
    return selected.profile, f'{selected.name}方案装入相同货物，按{criteria}比较表现更好。'


def explain_unloaded(request, pieces, reference_counts=None, *, manual=False) -> list[UnloadedCargoReason]:
    counts = Counter(piece.cargo_id for piece in pieces)
    remaining_weight = request.container.max_payload_g - sum(piece.weight_g for piece in pieces)
    container = request.container
    margin = 2 * container.clearance_mm
    reasons = []
    for cargo in request.cargo_items:
        missing = cargo.quantity - counts[cargo.id]
        if missing <= 0:
            continue
        selected_drop = max(0, reference_counts[cargo.id] - counts[cargo.id]) if reference_counts is not None else 0
        if selected_drop:
            reasons.append(UnloadedCargoReason(cargo_id=cargo.id, sku=cargo.sku, quantity=selected_drop,
                code='EASY_TRADEOFF', message='为减少装卸操作而从装载率方案中减装。', suggestion='选用装载率优先方案，或调低允许少装件数。'))
            missing -= selected_drop
        if not missing:
            continue
        if manual:
            code, message, suggestion = 'MANUAL', '当前人工布局中未放置。', '检查未装清单，再调整位置或重新计算。'
        elif not orientation_options(request, cargo):
            dimensions = (container.inner_length_mm, container.inner_width_mm, container.inner_height_mm)
            rotated = [cargo.dimensions_for(rotation) for rotation in cargo.allowed_orientations]
            in_container = [dims for dims in rotated if all(size <= limit - margin for size, limit in zip(dims, dimensions))]
            if not in_container:
                code, message, suggestion = 'DIMENSIONS', '允许的朝向均超过柜内有效尺寸。', '复核货物尺寸、允许朝向与安全边距，或更换柜型。'
            elif not any(width <= container.door_width_mm - margin and height <= container.door_height_mm - margin for _, width, height in in_container):
                code, message, suggestion = 'DOOR', '柜内可容纳的朝向均无法通过柜门。', '核对柜门尺寸，或在包装许可时增加朝向。'
            else:
                code, message, suggestion = 'DOOR_RESERVE', '可通过柜门的朝向超过强制预留后的净长。', '调整强制预留或选择更长的柜型。'
        elif remaining_weight < cargo.weight_g:
            code, message, suggestion = 'PAYLOAD', f'此布局剩余载重 {remaining_weight / 1000:g} kg，单件需 {cargo.weight_g / 1000:g} kg。', '对比更高载重柜型、分柜或调整必装货物。'
        else:
            code, message, suggestion = 'NO_POSITION_FOUND', f'此布局仍余载重 {remaining_weight / 1000:g} kg，搜索尚未找到满足尺寸、支撑与装卸约束的放置位置。', '检查分层空隙、实际允许朝向和叠放参数，或比较其他柜型。'
        reasons.append(UnloadedCargoReason(cargo_id=cargo.id, sku=cargo.sku, quantity=missing, code=code, message=message, suggestion=suggestion))
    return reasons
