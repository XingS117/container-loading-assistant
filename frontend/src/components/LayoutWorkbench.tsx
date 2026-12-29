import { useEffect, useReducer, useRef, useState } from "react";
import { LoadVisualizer } from "./LoadVisualizer";
import { reviewLayout } from "../lib/api";
import { orientationsFor } from "../lib/cargo";
import { constrainMove, editHistory, geometryError, relocateDraft, removeDraft, swapDraft } from "../lib/workbench";
import type { CargoInput, ContainerSpec, LayoutReviewResponse, Orientation, PackingSolution, Placement } from "../types";

interface Props {
  solution: PackingSolution;
  container: ContainerSpec;
  cargoItems: CargoInput[];
  itemGapCm: number;
  forceDoorBuffer?: boolean;
  onApply: (solution: PackingSolution, lockedCargoIds: Set<string>, lockedPlacementIds?: Set<string>) => void;
  initialLockedCargoIds?: Set<string>;
  initialLockedPlacementIds?: Set<string>;
  onClose: () => void;
}

export function LayoutWorkbench({ solution, container, cargoItems, itemGapCm, forceDoorBuffer = false, onApply, onClose, initialLockedCargoIds, initialLockedPlacementIds }: Props) {
  const [history, dispatch] = useReducer(editHistory, { past: [], present: solution.placements, future: [] });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [swapTargetId, setSwapTargetId] = useState('');
  const [locked, setLocked] = useState<Set<string>>(new Set(initialLockedCargoIds));
  const [lockedPieces, setLockedPieces] = useState<Set<string>>(new Set(initialLockedPlacementIds));
  const [wholeCargo, setWholeCargo] = useState(false);
  const [moving, setMoving] = useState(false);
  const [search, setSearch] = useState("");
  const [position, setPosition] = useState(["0", "0", "0"]);
  const [review, setReview] = useState<{ placements: Placement[]; result: LayoutReviewResponse } | null>(null);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [moveNotice, setMoveNotice] = useState("");
  const [checking, setChecking] = useState(false);
  const busyRef = useRef(false);
  const aliveRef = useRef(true);
  const [panel, setPanel] = useState<"cargo" | "inspect" | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const placements = history.present;
  const selected = placements.find(p => p.id === selectedId);
  const cargo = cargoItems.find(c => c.id === selected?.cargo_id);
  const currentReview = review?.placements === placements ? review.result : null;
  const invalidIds = currentReview?.errors.flatMap(e => e.placement_ids) ?? [];
  const dirty = JSON.stringify(placements) !== JSON.stringify(solution.placements) || [...locked].sort().join('|') !== [...(initialLockedCargoIds ?? [])].sort().join('|') || [...lockedPieces].sort().join('|') !== [...(initialLockedPlacementIds ?? [])].sort().join('|');
  const isPlacementLocked = (id: string) => lockedPieces.has(id);
  const preservesPieceLocks = (next: Placement[]) => [...lockedPieces].every(id => {
    const original = placements.find(item => item.id === id);
    const candidate = next.find(item => item.id === id);
    return original && candidate && original.x_mm === candidate.x_mm && original.y_mm === candidate.y_mm && original.z_mm === candidate.z_mm && original.rotation === candidate.rotation;
  });
  const names = Object.fromEntries(cargoItems.map(c => [c.id, c.sku]));
  const loadedCounts = Object.fromEntries(cargoItems.map(c => [c.id, placements.filter(p => p.cargo_id === c.id).length]));
  const unloaded = cargoItems.map(c => ({ cargo: c, count: c.quantity - loadedCounts[c.id] })).filter(item => item.count > 0);

  useEffect(() => {
    aliveRef.current = true;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => { aliveRef.current = false; document.body.style.overflow = overflow; previous?.focus(); };
  }, []);

  useEffect(() => {
    setPosition(selected ? [selected.x_mm / 10, selected.y_mm / 10, selected.z_mm / 10].map(String) : ["0", "0", "0"]);
  }, [selected]);

  useEffect(() => {
    let active = true;
    setError("");
    const timer = window.setTimeout(() => {
      reviewLayout(
        container,
        cargoItems,
        placements,
        itemGapCm,
        forceDoorBuffer,
        solution.profile,
      )
        .then(result => { if (active) setReview({ placements, result }); })
        .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : "检查失败，请重试"); });
    }, 600);
    return () => { active = false; window.clearTimeout(timer); };
  }, [placements, container, cargoItems, itemGapCm, forceDoorBuffer, solution.profile]);

  const edit = async (next: Placement[], notice = '') => {
    if (busyRef.current) return;
    if (next === placements || JSON.stringify(next) === JSON.stringify(placements)) return;
    if (!preservesPieceLocks(next)) { setActionError('调整会移动或移除已单件锁定的货物，请先解除锁定。'); return; }
    const issue = geometryError(next, container, itemGapCm * 10);
    if (issue) { setActionError(issue); return; }
    busyRef.current = true; setChecking(true); setActionError(""); setMoveNotice("");
    try {
      const result = await reviewLayout(
        container,
        cargoItems,
        next,
        itemGapCm,
        forceDoorBuffer,
        solution.profile,
      );
      if (!aliveRef.current) return;
      if (!result.valid || !result.metrics) { setActionError(result.errors.map(e => e.message).join('；') || '校验未通过，已保留原位置'); return; }
      dispatch({ type: "edit", placements: next });
      setMoveNotice(notice);
    } catch (reason) {
      if (aliveRef.current) setActionError(`${reason instanceof Error ? reason.message : '检查失败'}，已保留原位置`);
    } finally {
      busyRef.current = false;
      if (aliveRef.current) setChecking(false);
    }
  };
  const move = (id: string, x: number, y: number, z?: number) => {
    const item = placements.find(p => p.id === id);
    if (!item || isPlacementLocked(id) || locked.has(item.cargo_id)) return;
    if (z !== undefined) { edit(constrainMove(placements, id, [x, y, z], wholeCargo, locked, container)); return; }
    const result = relocateDraft(placements, id, [x, y], wholeCargo, locked, container, itemGapCm * 10);
    if (result.error) { setActionError(result.error); return; }
    const count = result.placements.filter((p, i) => p.id !== id && !(wholeCargo && p.cargo_id === item.cargo_id) && p.z_mm !== placements[i].z_mm).length;
    edit(result.placements, `${result.snapped ? '已吸附对齐；' : ''}${count ? `搬移完成，原货位 ${count} 件货物已向下归位；可撤销整次操作` : '已自动落在柜底或承载面，可撤销'}`);
  };
  const rotate = (rotation: Orientation) => {
    if (!selected || !cargo || isPlacementLocked(selected.id) || locked.has(cargo.id) || !orientationsFor(cargo.orientation_mode).includes(rotation)) return;
    const dims: Record<string, number> = { L: Math.round(cargo.length_cm * 10), W: Math.round(cargo.width_cm * 10), H: Math.round(cargo.height_cm * 10) };
    edit(placements.map(p => p.id !== selected.id ? p : { ...p, rotation, length_mm: dims[rotation[0]], width_mm: dims[rotation[1]], height_mm: dims[rotation[2]] }));
  };
  const previewMove = (id: string, x: number, y: number) => {
    const item = placements.find(p => p.id === id);
    if (!item || isPlacementLocked(id) || locked.has(item.cargo_id)) return null;
    const result = relocateDraft(placements, id, [x, y], wholeCargo, locked, container, itemGapCm * 10);
    return result.error ? null : result.placements.find(p => p.id === id) ?? null;
  };
  const removeSelected = () => {
    if (!selected || !cargo || cargo.must_load || isPlacementLocked(selected.id) || locked.has(cargo.id)) return;
    const result = removeDraft(placements, selected.id, locked, container, itemGapCm * 10);
    if (result.error) { setActionError(result.error); return; }
    const settledCount = result.placements.filter(p => p.z_mm !== placements.find(original => original.id === p.id)?.z_mm).length;
    edit(result.placements, `已移出 ${cargo.sku} 第 ${selected.instance_index + 1} 件并转入未装清单，订单数量不变。${settledCount ? `${settledCount} 件上层货物已向下归位。` : ''}可撤销恢复。`);
  };
  const swapSelected = () => {
    if (!selected || isPlacementLocked(selected.id)) return;
    const result = swapDraft(placements, selected.id, swapTargetId, locked, container, itemGapCm * 10);
    if (result.error) { setActionError(result.error); return; }
    edit(result.placements, '两件货物的位置已交换，尺寸、朝向和订单数量不变；可撤销。');
  };
  const close = () => { if (!dirty || window.confirm("放弃本次尚未应用的调整？")) onClose(); };
  const apply = () => {
    if (!currentReview?.valid || !currentReview.metrics) return;
    const finalPlacements = currentReview.placements ?? placements;
    const loaded = Object.fromEntries(cargoItems.map(c => [c.id, finalPlacements.filter(p => p.cargo_id === c.id).length]));
    const remaining = Object.fromEntries(cargoItems.map(c => [c.id, c.quantity - loaded[c.id]]));
    const nextSolution: PackingSolution = { ...solution, placements: finalPlacements, loaded_counts: loaded, unloaded_counts: remaining, metrics: currentReview.metrics, zones: currentReview.zones, identical_to: null,
      unloaded_reasons: currentReview.unloaded_reasons,
      assessment: currentReview.diagnostics && solution.assessment ? {...solution.assessment,status:'manual_review',diagnostics:currentReview.diagnostics,
        deltas:{},tradeoffs:[],unmet_soft_goals:[...(!currentReview.diagnostics.complete?['复杂布局分析不完整，请结合分层图复核']:[]),
          ...(currentReview.diagnostics.large_void_count?[`仍有 ${currentReview.diagnostics.large_void_count} 处大空白`]:[]),
          ...(currentReview.metrics.length_imbalance_pct>10||currentReview.metrics.width_imbalance_pct>10?['前后或左右偏差仍超过 10%']:[]),
          ...((container.inner_length_mm-Math.max(0,...finalPlacements.map(p=>p.x_mm+p.length_mm)))<300?['实际柜门预留不足默认目标 300mm，请现场复核操作空间']:[]),
          ...(Object.values(remaining).some(n=>n>0)?['仍有货物未装入，请安排后续装运']:[])]}:null,
      pros: ["人工调整已通过边界、碰撞、朝向、支撑和承重规则检查"],
      cons: ["几何校验不替代现场绑扎、运输动态稳定性和装卸可达性复核"],
      warnings: [currentReview.placements ? "装载步骤已按新位置和上下支撑关系重新生成，请现场复核搬运通道和柜门操作空间" : "人工调整后请按新布局复核装载顺序和柜门操作空间",
        ...cargoItems.filter(c => remaining[c.id] > 0).map(c => `${c.sku} 未装 ${remaining[c.id]} 件，仍保留在订单中，请安排后续装运`)],
    };
    if (lockedPieces.size || initialLockedPlacementIds?.size) onApply(nextSolution, locked, lockedPieces);
    else onApply(nextSolution, locked);
  };

  return <div className="layout-workbench no-print" role="dialog" aria-modal="true" aria-label="装柜编辑工作台" onKeyDown={event => {
    if (event.key === "Escape") { event.preventDefault(); setMoving(false); }
    if (event.key === "Tab") {
      const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]')).filter(el => el.getClientRects().length);
      if (event.shiftKey && document.activeElement === focusable[0]) { event.preventDefault(); focusable.at(-1)?.focus(); }
      else if (!event.shiftKey && document.activeElement === focusable.at(-1)) { event.preventDefault(); focusable[0]?.focus(); }
    }
  }}>
    <header className="workbench-header">
      <div><small>LAYOUT STUDIO · {solution.name}</small><h1>装柜编辑工作台</h1></div>
      <div className="workbench-actions">
        <button ref={closeRef} onClick={close}>返回方案</button>
        <button disabled={checking || !history.past.length} onClick={() => { setActionError(''); setMoveNotice(''); dispatch({ type: "undo" }); }}>撤销</button>
        <button disabled={checking || !history.future.length} onClick={() => { setActionError(''); setMoveNotice(''); dispatch({ type: "redo" }); }}>重做</button>
        <button disabled={checking || !dirty} onClick={() => { setLocked(new Set(initialLockedCargoIds)); setLockedPieces(new Set(initialLockedPlacementIds)); edit(solution.placements); }}>恢复原方案</button>
        <button className="workbench-apply" disabled={checking || !dirty || !currentReview?.valid || !currentReview.metrics} onClick={apply}>应用调整</button>
      </div>
    </header>
    <nav className="workbench-mode" aria-label="编辑操作">
      <button aria-pressed={!moving} onClick={() => setMoving(false)}>浏览 / 选择</button>
      <button aria-pressed={moving} onClick={() => setMoving(true)}>移动货物</button>
      <span>{moving ? "拖动自动贴边对齐并落位，保留设置间隙；原货位上层向下归位。Esc 取消" : "点击货物选中；拖动空白处转视角，滚轮缩放"}</span>
      <button className="workbench-panel-toggle" onClick={() => setPanel(panel === "cargo" ? null : "cargo")}>货物列表</button>
      <button className="workbench-panel-toggle" onClick={() => setPanel(panel === "inspect" ? null : "inspect")}>坐标 / 检查</button>
    </nav>
    <div className="workbench-body">
      <aside className={`workbench-cargo ${panel === "cargo" ? "is-open" : ""}`}>
        <h2>选择货物 <small>{placements.length} 件</small></h2>
        <input aria-label="搜索货物" placeholder="搜索货物名称" value={search} onChange={e => setSearch(e.target.value)} />
        <div className="workbench-cargo-list">{placements.filter(p => (names[p.cargo_id] ?? p.cargo_id).toLowerCase().includes(search.toLowerCase())).slice(0, 300).map(p => <button key={p.id} aria-pressed={p.id === selectedId} onClick={() => { setSelectedId(p.id); setPanel(null); }}>
          {names[p.cargo_id]} · 第 {p.instance_index + 1} 件{locked.has(p.cargo_id) && <small>已锁定</small>}
        </button>)}</div>
        {placements.length > 300 && <p>列表最多显示 300 件，请搜索缩小范围，也可在图中选择。</p>}
        <section className="workbench-unloaded" aria-label="未装清单">
          <h2>未装清单 <small>{unloaded.reduce((sum, item) => sum + item.count, 0)} 件</small></h2>
          {unloaded.length ? unloaded.map(({cargo, count}) => <p key={cargo.id}>{cargo.sku}：未装 {count} / {cargo.quantity} 件</p>) : <p>当前订单已全部装入</p>}
          <small>移出不会删除订单货物。可用“撤销”或“恢复原方案”恢复本次编辑中的移出操作；应用后可在方案页恢复原始布局。</small>
        </section>
      </aside>
      <div className="workbench-canvas">
        <LoadVisualizer container={container} solution={{ ...solution, placements, zones: [] }} cargoItems={cargoItems}
          lockedPlacementIds={lockedPieces}
          selectedCargoId={selected?.cargo_id} selectedPlacementId={selectedId} onSelectPlacement={setSelectedId}
          onSelectCargo={id => setSelectedId(placements.find(p => p.cargo_id === id)?.id ?? null)}
          onMovePlacement={moving && !checking ? move : undefined} previewMove={previewMove} editing={moving && !checking} hideLegend lockedCargoIds={locked} invalidPlacementIds={invalidIds} />
        {(actionError || checking) && <div className="workbench-action-status" role="alert">{checking ? '正在校验承重和摆放规则…' : actionError}</div>}
        {moveNotice && !actionError && !checking && <div className="workbench-action-status" role="status">{moveNotice}</div>}
        <div className="workbench-caption">{selected ? `${names[selected.cargo_id]} · 第 ${selected.instance_index + 1} 件` : "先点击货物，再选择移动或输入坐标"} · 未应用草稿</div>
      </div>
      <aside className={`workbench-inspector ${panel === "inspect" ? "is-open" : ""}`}>
        <h2>位置与朝向</h2>
        {selected && cargo ? <>
          <fieldset disabled={checking} className="workbench-edit-fields">
          <p>{cargo.sku} · 第 {selected.instance_index + 1} 件</p>
          <div className="workbench-piece-actions">
            <button disabled={locked.has(cargo.id) || cargo.must_load} onClick={removeSelected}>移出选中单件</button>
            <small>{cargo.must_load ? '该货物为本柜必装，不能移出；如需改变要求，请返回订单修改。' : '仅移出当前这一件，上层安全归位后转入未装清单；不受整批移动开关影响。'}</small>
            <label>交换对象<select aria-label="交换对象" value={swapTargetId} disabled={locked.has(cargo.id)} onChange={e => setSwapTargetId(e.target.value)}>
              <option value="">选择另一件货物</option>
              {placements.filter(p => p.id !== selected.id).map(p => <option key={p.id} value={p.id} disabled={locked.has(p.cargo_id)}>{names[p.cargo_id]} · 第 {p.instance_index + 1} 件{locked.has(p.cargo_id) ? '（已锁定）' : ''}</option>)}
            </select></label>
            <button disabled={locked.has(cargo.id) || !swapTargetId || swapTargetId === selected.id || !placements.some(p => p.id === swapTargetId && !locked.has(p.cargo_id))} onClick={swapSelected}>交换两件位置</button>
            <small>交换两件的位置，保留各自尺寸和朝向；重叠、悬空或承重不符时保留原布局。</small>
          </div>
          <label><input type="checkbox" checked={wholeCargo} onChange={e => setWholeCargo(e.target.checked)} />移动同 SKU 全部货物</label>
          <button onClick={() => setLocked(previous => { const next = new Set(previous); if (next.has(cargo.id)) next.delete(cargo.id); else next.add(cargo.id); return next; })}>{locked.has(cargo.id) ? "解锁该 SKU" : "锁定该 SKU"}</button>
          <button disabled={locked.has(cargo.id)} aria-pressed={lockedPieces.has(selected.id)} onClick={() => setLockedPieces(current => { const next = new Set(current); if (next.has(selected.id)) next.delete(selected.id); else next.add(selected.id); return next; })}>{lockedPieces.has(selected.id) ? '解锁当前单件' : '锁定当前单件'}</button>
          {locked.has(cargo.id) && <small>重算保留该 SKU 的位置和朝向；上层由其他 SKU 承载时，请一并锁定下方支撑货物。</small>}
          <label className="workbench-readonly-field">货物尺寸（不可修改）<input aria-label="货物尺寸（不可修改）" value={`${cargo.length_cm} × ${cargo.width_cm} × ${cargo.height_cm} cm`} readOnly /></label>
          <div className="workbench-nudge" role="group" aria-label="按货物尺寸平移">
            <button disabled={locked.has(cargo.id)} onClick={() => move(selected.id, selected.x_mm - selected.length_mm - itemGapCm * 10, selected.y_mm)}>向柜头移一件</button>
            <button disabled={locked.has(cargo.id)} onClick={() => move(selected.id, selected.x_mm + selected.length_mm + itemGapCm * 10, selected.y_mm)}>向柜门移一件</button>
            <button disabled={locked.has(cargo.id)} onClick={() => move(selected.id, selected.x_mm, selected.y_mm - selected.width_mm - itemGapCm * 10)}>左移一件宽</button>
            <button disabled={locked.has(cargo.id)} onClick={() => move(selected.id, selected.x_mm, selected.y_mm + selected.width_mm + itemGapCm * 10)}>右移一件宽</button>
            <button disabled={locked.has(cargo.id)} onClick={() => rotate(`${selected.rotation[1]}${selected.rotation[0]}${selected.rotation[2]}` as Orientation)}>水平旋转 90°</button>
            <button disabled={locked.has(cargo.id)} onClick={() => move(selected.id, selected.x_mm, selected.y_mm, container.clearance_mm ?? 0)}>放回底层</button>
          </div>
          <small>靠近柜壁或相邻货物约 5cm 内自动吸附，小件范围相应缩小，保留设置间隙。步距为当前长/宽加间隙。移开底层时原上层向下归位；精确 XYZ 不吸附，须有完整支撑。</small>
          <div className="workbench-coordinates">{["X 柜长 cm", "Y 柜宽 cm", "Z 高度 cm"].map((label, i) => <label key={label}>{label}<input aria-label={label} type="number" step="1" value={position[i]} disabled={locked.has(cargo.id) || lockedPieces.has(selected.id)} onChange={e => setPosition(p => p.map((v, j) => i === j ? e.target.value : v))} /></label>)}</div>
          <button disabled={locked.has(cargo.id)} onClick={() => {
            if (position.slice(0, 2).some(v => !v.trim() || !Number.isFinite(Number(v)))) { setActionError('请输入有效的 X、Y 坐标'); return; }
            move(selected.id, Number(position[0]) * 10, Number(position[1]) * 10);
          }}>按 X / Y 自动落位</button>
          <button disabled={locked.has(cargo.id)} onClick={() => {
            if (position.some(v => !v.trim() || !Number.isFinite(Number(v)))) { setError("请输入有效坐标"); return; }
            move(selected.id, Number(position[0]) * 10, Number(position[1]) * 10, Number(position[2]) * 10);
          }}>预览坐标</button>
          <label>当前单件朝向<select aria-label="当前单件朝向" disabled={locked.has(cargo.id)} value={selected.rotation} onChange={e => rotate(e.target.value as Orientation)}>{orientationsFor(cargo.orientation_mode).map(r => <option key={r}>{r}</option>)}</select></label>
          <small>L=原长，W=原宽，H=原高；按柜长、柜宽、高度依次排列。仅显示货物允许的朝向。</small>
          </fieldset>
        </> : <p>请选择一件货物，或在左侧搜索。</p>}
        <h2>安全复核</h2>
        <p role="status">{error || (!currentReview ? "正在检查当前草稿…" : currentReview.valid ? "规则检查通过，可应用；现场仍需复核" : "当前草稿不能应用，请处理以下问题")}</p>
        {currentReview?.errors.map((issue, i) => <button className="workbench-issue" key={`${issue.code}-${i}`} onClick={() => setSelectedId(issue.placement_ids[0] ?? null)}>{issue.message}</button>)}
        {error && <button onClick={() => dispatch({ type: "edit", placements: [...placements] })}>重新检查</button>}
        <h2>调整前 → 当前</h2>
        <p>装入件数：{solution.metrics.loaded_pieces} → {placements.length}</p>
        <p>前后偏差：{solution.metrics.length_imbalance_pct}% → {currentReview?.metrics ? `${currentReview.metrics.length_imbalance_pct}%` : "待校验"}</p>
        <p>左右偏差：{solution.metrics.width_imbalance_pct}% → {currentReview?.metrics ? `${currentReview.metrics.width_imbalance_pct}%` : "待校验"}</p>
        <p>最大底层空隙：{solution.metrics.floor_largest_gap_mm ?? "—"} → {currentReview?.metrics?.floor_largest_gap_mm ?? "待校验"} mm</p>
      </aside>
    </div>
  </div>;
}
