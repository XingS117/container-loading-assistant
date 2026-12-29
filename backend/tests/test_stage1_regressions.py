import asyncio
import json
import threading
from pathlib import Path

import httpx
import pytest

from app import main
from app.layout_review import LayoutReviewRequest, review_layout
from app.models import (
    CargoSpec,
    ContainerSpec,
    PackRequest,
    PackResponse,
    Placement,
)
from app.packing import PackingFailure, pack_order
from app.validator import validate_solution


ROOT = Path(__file__).resolve().parents[2]


def container_20gp() -> ContainerSpec:
    return ContainerSpec(
        id="20gp",
        name="20GP",
        inner_length_mm=5898,
        inner_width_mm=2352,
        inner_height_mm=2393,
        door_width_mm=2340,
        door_height_mm=2280,
        max_payload_g=28_200_000,
    )


def test_orientation_search_loads_all_21_pieces_when_default_orientation_falls_short():
    cargo = CargoSpec(
        id="mixed-orientation",
        sku="MIXED",
        name="可换向托盘",
        kind="carton",
        length_mm=1550,
        width_mm=790,
        height_mm=780,
        weight_g=10_000,
        quantity=21,
        allowed_orientations=["LWH", "LHW", "WLH", "WHL", "HLW", "HWL"],
        stackable=True,
        max_layers=2,
        max_top_load_g=100_000,
        must_load=False,
    )

    response = pack_order(PackRequest(container=container_20gp(), cargo_items=[cargo]))

    assert [solution.loaded_counts[cargo.id] for solution in response.solutions] == [21, 21, 21]
    assert [
        validate_solution(
            container_20gp(),
            [cargo],
            solution.placements,
            item_gap_mm=0,
        ).valid
        for solution in response.solutions
    ] == [True, True, True]


def test_fragile_pallet_forbids_cartons_on_top_unless_explicitly_confirmed():
    pallet = CargoSpec(
        id="fragile-pallet",
        sku="FRAGILE-P",
        name="易碎整托",
        kind="pallet",
        length_mm=1000,
        width_mm=1000,
        height_mm=1000,
        weight_g=150_000,
        quantity=1,
        allowed_orientations=["LWH"],
        stackable=False,
        max_layers=1,
        max_top_load_g=500_000,
        fragile=True,
    )
    carton = CargoSpec(
        id="carton",
        sku="CARTON",
        name="散箱",
        kind="carton",
        length_mm=500,
        width_mm=500,
        height_mm=500,
        weight_g=10_000,
        quantity=1,
        allowed_orientations=["LWH"],
        stackable=True,
        max_layers=2,
        max_top_load_g=100_000,
    )
    tight_container = ContainerSpec(
        id="tight",
        name="紧凑柜",
        inner_length_mm=1000,
        inner_width_mm=1000,
        inner_height_mm=2000,
        door_width_mm=1000,
        door_height_mm=2000,
        max_payload_g=1_000_000,
        clearance_mm=0,
    )
    top_placements = [
        Placement(
            id="fragile-pallet-0",
            cargo_id="fragile-pallet",
            instance_index=0,
            x_mm=0,
            y_mm=0,
            z_mm=0,
            length_mm=1000,
            width_mm=1000,
            height_mm=1000,
            rotation="LWH",
            weight_g=150_000,
            step=1,
        ),
        Placement(
            id="carton-0",
            cargo_id="carton",
            instance_index=0,
            x_mm=0,
            y_mm=0,
            z_mm=1000,
            length_mm=500,
            width_mm=500,
            height_mm=500,
            rotation="LWH",
            weight_g=10_000,
            step=2,
        ),
    ]

    validation = validate_solution(
        tight_container,
        [pallet, carton],
        top_placements,
    )
    assert "FRAGILE_PALLET_TOP" in {issue.code for issue in validation.errors}

    response = pack_order(
        PackRequest(
            container=tight_container,
            cargo_items=[pallet, carton],
            door_buffer_mm=0,
        )
    )
    assert all(solution.loaded_counts[carton.id] == 0 for solution in response.solutions)
    assert all(
        all(p.cargo_id != "carton" or p.z_mm == 0 for p in solution.placements)
        for solution in response.solutions
    )

    permitted_pallet = pallet.model_copy(update={"allow_carton_on_top": True})
    assert permitted_pallet.allow_carton_on_top is True
    assert validate_solution(
        tight_container,
        [permitted_pallet, carton],
        top_placements,
    ).valid


def test_unload_order_rejects_later_cargo_blocking_an_earlier_batch():
    container = ContainerSpec(
        id="unload",
        name="卸货校验柜",
        inner_length_mm=3000,
        inner_width_mm=1000,
        inner_height_mm=2000,
        door_width_mm=1000,
        door_height_mm=2000,
        max_payload_g=1_000_000,
        clearance_mm=0,
    )
    first = CargoSpec(
        id="first",
        sku="FIRST",
        name="先卸",
        kind="carton",
        length_mm=1000,
        width_mm=1000,
        height_mm=1000,
        weight_g=10_000,
        quantity=1,
        allowed_orientations=["LWH"],
        stackable=False,
        max_layers=1,
        unload_order=1,
    )
    later = CargoSpec(
        id="later",
        sku="LATER",
        name="后卸",
        kind="carton",
        length_mm=1000,
        width_mm=1000,
        height_mm=1000,
        weight_g=10_000,
        quantity=1,
        allowed_orientations=["LWH"],
        stackable=False,
        max_layers=1,
        unload_order=2,
    )

    def placed(cargo_id: str, instance_index: int, x_mm: int, z_mm: int) -> Placement:
        return Placement(
            id=f"{cargo_id}-{instance_index}",
            cargo_id=cargo_id,
            instance_index=instance_index,
            x_mm=x_mm,
            y_mm=0,
            z_mm=z_mm,
            length_mm=1000,
            width_mm=1000,
            height_mm=1000,
            rotation="LWH",
            weight_g=10_000,
            step=1,
        )

    blocked_behind = [
        placed("first", 0, 0, 0),
        placed("later", 0, 1000, 0),
    ]
    assert "UNLOAD_ORDER_CONFLICT" in {
        issue.code
        for issue in validate_solution(container, [first, later], blocked_behind).errors
    }

    blocked_above = [
        placed("first", 0, 0, 0),
        placed("later", 0, 0, 1000),
    ]
    assert "UNLOAD_ORDER_CONFLICT" in {
        issue.code
        for issue in validate_solution(container, [first, later], blocked_above).errors
    }

    reachable = [
        placed("later", 0, 0, 0),
        placed("first", 0, 1000, 0),
    ]
    assert validate_solution(container, [first, later], reachable).valid


def test_door_buffer_is_soft_by_default_and_can_be_enforced_by_request():
    container = ContainerSpec(
        id="door",
        name="门端规则柜",
        inner_length_mm=2100,
        inner_width_mm=1000,
        inner_height_mm=2100,
        door_width_mm=1000,
        door_height_mm=2100,
        max_payload_g=1_000_000,
        clearance_mm=0,
    )
    items = [
        CargoSpec(
            id=cargo_id,
            sku=cargo_id.upper(),
            name=cargo_id,
            kind="carton",
            length_mm=1000,
            width_mm=1000,
            height_mm=1000,
            weight_g=10_000,
            quantity=1,
            allowed_orientations=["LWH"],
            stackable=False,
            max_layers=1,
            must_load=True,
        )
        for cargo_id in ("left", "right")
    ]
    locked = Placement(
        id="left-0",
        cargo_id="left",
        instance_index=0,
        x_mm=0,
        y_mm=0,
        z_mm=0,
        length_mm=1000,
        width_mm=1000,
        height_mm=1000,
        rotation="LWH",
        weight_g=10_000,
        step=1,
    )

    soft_request = PackRequest(
        container=container,
        cargo_items=items,
        locked_placements=[locked],
        door_buffer_mm=300,
    )
    assert soft_request.force_door_buffer is False
    soft_response = pack_order(soft_request)
    assert [solution.loaded_counts for solution in soft_response.solutions] == [
        {"left": 1, "right": 1},
        {"left": 1, "right": 1},
        {"left": 1, "right": 1},
    ]

    manual = [
        locked,
        locked.model_copy(
            update={
                "id": "right-0",
                "cargo_id": "right",
                "x_mm": 1000,
            }
        ),
    ]
    soft_review = LayoutReviewRequest(
        container=container,
        cargo_items=items,
        placements=manual,
        door_buffer_mm=300,
    )
    assert review_layout(soft_review).valid

    forced_review = LayoutReviewRequest(
        container=container,
        cargo_items=items,
        placements=manual,
        door_buffer_mm=300,
        force_door_buffer=True,
    )
    reviewed = review_layout(forced_review)
    assert not reviewed.valid
    assert "DOOR_BUFFER_VIOLATION" in {issue.code for issue in reviewed.errors}

    forced_request = PackRequest(
        container=container,
        cargo_items=items,
        door_buffer_mm=300,
        force_door_buffer=True,
    )
    with pytest.raises(PackingFailure):
        pack_order(forced_request)


def test_locked_recalculation_keeps_the_high_fill_selected_cargo_set():
    container = ContainerSpec(
        id="locked-set",
        name="锁定集合柜",
        inner_length_mm=3400,
        inner_width_mm=1000,
        inner_height_mm=2100,
        door_width_mm=1000,
        door_height_mm=2100,
        max_payload_g=110_000,
        clearance_mm=0,
    )
    items = [
        CargoSpec(
            id="locked",
            sku="L",
            name="锁定件",
            kind="carton",
            length_mm=1000,
            width_mm=1000,
            height_mm=1000,
            weight_g=10_000,
            quantity=1,
            allowed_orientations=["LWH"],
            stackable=False,
            max_layers=1,
            must_load=True,
        ),
        CargoSpec(
            id="middle",
            sku="B",
            name="中型件",
            kind="carton",
            length_mm=1000,
            width_mm=1000,
            height_mm=1000,
            weight_g=45_000,
            quantity=2,
            allowed_orientations=["LWH"],
            stackable=False,
            max_layers=1,
        ),
        CargoSpec(
            id="heavy",
            sku="D",
            name="重型件",
            kind="carton",
            length_mm=900,
            width_mm=1000,
            height_mm=1000,
            weight_g=95_000,
            quantity=1,
            allowed_orientations=["LWH"],
            stackable=False,
            max_layers=1,
        ),
    ]
    locked = Placement(
        id="locked-0",
        cargo_id="locked",
        instance_index=0,
        x_mm=0,
        y_mm=0,
        z_mm=0,
        length_mm=1000,
        width_mm=1000,
        height_mm=1000,
        rotation="LWH",
        weight_g=10_000,
        step=1,
    )

    response = pack_order(
        PackRequest(
            container=container,
            cargo_items=items,
            locked_placements=[locked],
            door_buffer_mm=0,
        )
    )

    assert [solution.loaded_counts for solution in response.solutions] == [
        {"locked": 1, "middle": 2, "heavy": 0},
        {"locked": 1, "middle": 2, "heavy": 0},
        {"locked": 1, "middle": 2, "heavy": 0},
    ]


def test_generated_layout_and_manual_review_use_the_same_loading_steps():
    case = json.loads(
        (ROOT / "backend/evaluation/cases/user-abc-test.json").read_text(
            encoding="utf-8"
        )
    )
    request = PackRequest.model_validate(case["request"])
    response = pack_order(request)

    for solution in response.solutions:
        reviewed = review_layout(
            LayoutReviewRequest(
                **request.model_dump(),
                placements=solution.placements,
                solution_profile=solution.profile,
            )
        )
        assert reviewed.valid
        assert {p.id: p.step for p in reviewed.placements} == {
            p.id: p.step for p in solution.placements
        }
        assert [zone.model_dump() for zone in reviewed.zones] == [
            zone.model_dump() for zone in solution.zones
        ]


def _large_5000_payload():
    cargo_id = "cargo_1790000000000_1"
    container = {
        "id": "large",
        "name": "大单柜",
        "inner_length_mm": 5898,
        "inner_width_mm": 2352,
        "inner_height_mm": 2393,
        "door_width_mm": 2340,
        "door_height_mm": 2280,
        "max_payload_g": 28_200_000,
        "clearance_mm": 0,
    }
    cargo = {
        "id": cargo_id,
        "sku": "SKU-01",
        "name": "小型纸箱",
        "kind": "carton",
        "length_mm": 100,
        "width_mm": 100,
        "height_mm": 100,
        "weight_g": 1000,
        "quantity": 5000,
        "allowed_orientations": ["LWH"],
        "stackable": True,
        "max_layers": 20,
        "max_top_load_g": 30_000,
        "fragile": False,
        "must_load": False,
        "unload_order": 0,
    }
    placements = []
    for column in range(5):
        for row in range(50):
            for layer in range(20):
                instance_index = (row * 5 + column) * 20 + layer
                placements.append(
                    {
                        "id": f"{cargo_id}-{instance_index}",
                        "cargo_id": cargo_id,
                        "instance_index": instance_index,
                        "x_mm": row * 100,
                        "y_mm": column * 100,
                        "z_mm": layer * 100,
                        "length_mm": 100,
                        "width_mm": 100,
                        "height_mm": 100,
                        "rotation": "LWH",
                        "weight_g": 1000,
                        "step": 1,
                    }
                )
    return {
        "container": container,
        "cargo_items": [cargo],
        "item_gap_mm": 0,
        "door_buffer_mm": 300,
        "placements": placements,
    }


def test_5000_piece_review_and_locked_job_are_not_rejected_at_one_megabyte(monkeypatch):
    body = _large_5000_payload()
    size = len(json.dumps(body, separators=(",", ":")).encode("utf-8"))
    assert 1024 * 1024 < size < 4 * 1024 * 1024

    async def scenario():
        async def calculate(_request):
            return PackResponse(request_id="large-order", solutions=[])

        monkeypatch.setattr(main, "run_pack_calculation", calculate)
        monkeypatch.setattr(
            main,
            "load_ai_layout_hint_diagnostic",
            lambda *args, **kwargs: main.LayoutHintResult(None),
        )
        monkeypatch.setattr(main, "pack_slots", threading.BoundedSemaphore(2))
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            reviewed = await client.post("/api/v1/layout/review", json=body)
            assert reviewed.status_code == 200
            assert reviewed.json()["valid"] is True

            locked_body = {key: value for key, value in body.items() if key != "placements"}
            locked_body["locked_placements"] = body["placements"]
            submitted = await client.post("/api/v1/pack/jobs", json=locked_body)
            assert submitted.status_code == 202
            job_id = submitted.json()["job_id"]
            for _ in range(100):
                state = await client.get(f"/api/v1/pack/jobs/{job_id}")
                if state.json()["phase"] in {"complete", "failed"}:
                    break
                await asyncio.sleep(0.01)
            assert state.json()["phase"] == "complete"

    asyncio.run(scenario())


def test_container_build_copies_sitemap_script_and_proxy_allows_large_requests():
    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    nginx = (ROOT / "deploy/nginx/packing.xingshuwen.com.conf").read_text(
        encoding="utf-8"
    )

    assert "COPY scripts ./scripts" in dockerfile
    assert "client_max_body_size 4m;" in nginx


def test_public_copy_matches_the_three_actual_solution_profiles():
    public_files = [ROOT / "frontend/index.html", ROOT / "README.md"]
    public_files.extend(
        ROOT / "frontend/public" / path
        for path in (
            "tutorial/weight-balancing/index.html",
            "tutorial/excel-import/index.html",
            "case/abc-test/index.html",
            "case/20gp-loading/index.html",
            "case/40hq-loading/index.html",
            "blog/container-loading-algorithm/index.html",
        )
    )
    text = "\n".join(path.read_text(encoding="utf-8") for path in public_files)

    assert "5 方案对比" not in text
    assert "五个可比较方案" not in text
    assert "不上传服务器" not in text
    assert "不上传货物" not in text
    assert "3 方案" in text or "三个可比较方案" in text or "三个" in text
