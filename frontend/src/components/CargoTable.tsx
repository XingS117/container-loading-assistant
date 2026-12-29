import { Download, Plus, Trash2, Upload } from "lucide-react";
import { useRef, useState } from "react";

import { createCargo } from "../lib/cargo";
import { COMMON_CARGO_PRESETS } from "../lib/cargoPresets";
import { deleteCargoLibraryEntry, loadCargoLibrary, saveCargoLibrary, type CargoLibraryEntry } from "../lib/cargoLibrary";
import type { CargoInput, CargoPreset } from "../types";

interface Props {
  rows: CargoInput[];
  onChange: (rows: CargoInput[]) => void;
  onLoadPreset?: (preset: CargoPreset) => void;
  onImportFile?: (file: File) => void;
  onDownloadTemplate?: () => void;
}

type NumericKey =
  | "length_cm"
  | "width_cm"
  | "height_cm"
  | "weight_kg"
  | "quantity"
  | "max_layers"
  | "max_top_load_kg"
  | "unload_order";

export function CargoTable({ rows, onChange, onLoadPreset, onImportFile, onDownloadTemplate }: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string>>({});
  const [presetOpen, setPresetOpen] = useState(false);
  const [libraryEntries, setLibraryEntries] = useState<CargoLibraryEntry[]>(() => loadCargoLibrary());
  const [libraryName, setLibraryName] = useState('');
  const [libraryError, setLibraryError] = useState('');
  const update = <K extends keyof CargoInput>(index: number, key: K, value: CargoInput[K]) => {
    onChange(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, [key]: value } : row)));
  };
  const draftKey = (rowId: string, key: NumericKey) => `${rowId}:${key}`;
  const numericValue = (row: CargoInput, key: NumericKey) => {
    if (numericDrafts[draftKey(row.id, key)] !== undefined) return numericDrafts[draftKey(row.id, key)];
    if (row[key] == null || (key === "quantity" && row.quantity === 0)) return "";
    return String(row[key]);
  };
  const updateNumber = (index: number, key: NumericKey, value: string) => {
    const row = rows[index];
    setNumericDrafts((current) => ({ ...current, [draftKey(row.id, key)]: value }));
    if (value === "") {
      if (key === "weight_kg") update(index, key, null);
      else update(index, key, key === 'max_top_load_kg' || key === 'unload_order' ? -1 : 0);
      return;
    }
    const number = Number(value);
    if (Number.isFinite(number)) update(index, key, number as CargoInput[NumericKey]);
  };
  const clearNumericDraft = (rowId: string, key: NumericKey) => {
    const keyToClear = draftKey(rowId, key);
    setNumericDrafts((current) => {
      const { [keyToClear]: _, ...remaining } = current;
      return remaining;
    });
  };
  const combinationPresets = COMMON_CARGO_PRESETS.filter((preset) => preset.kind === "组合");
  const singlePresets = COMMON_CARGO_PRESETS.filter((preset) => preset.kind === "单品");

  return (
    <section className="section-block cargo-section" aria-labelledby="cargo-heading">
      <div className="section-heading">
        <div>
          <span className="step-index">02</span>
          <h2 id="cargo-heading">货物清单</h2>
        </div>
        <div className="cargo-actions">
          {onLoadPreset && <div className="preset-picker">
            <button type="button" className="compact-button" onClick={() => setPresetOpen((open) => !open)} aria-expanded={presetOpen}>
              常见产品规格
            </button>
            {presetOpen && <div className="preset-menu" role="menu">
              <div className="preset-group">
                <strong>组合案例 · 整套加载</strong>
                {combinationPresets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onLoadPreset(preset);
                        setPresetOpen(false);
                      }}
                    >
                      <span>{preset.label}</span>
                      <small>{preset.containerHint} · {preset.description}</small>
                    </button>
                ))}
              </div>
              <div className="preset-group cargo-library-group">
                <strong>本机常用货物规格</strong>
                {libraryEntries.map(entry => <div className="cargo-library-row" key={entry.id}>
                  <button type="button" role="menuitem" onClick={() => { onLoadPreset({ id: entry.id, label: entry.name, kind: '组合', group: '本机常用货物规格', containerHint: '', description: entry.items.length + ' 种货物', items: entry.items }); setPresetOpen(false); }}>
                    <span>{entry.name}</span><small>{entry.items.length} 种货物 · {entry.items.reduce((sum, item) => sum + item.quantity, 0)} 件</small>
                  </button>
                  <button type="button" aria-label={'删除规格 ' + entry.name} onClick={() => { deleteCargoLibraryEntry(entry.id); setLibraryEntries(loadCargoLibrary()); }}>删除</button>
                </div>)}
                <form className="cargo-library-save" onSubmit={event => { event.preventDefault(); try { saveCargoLibrary(libraryName, rows); setLibraryEntries(loadCargoLibrary()); setLibraryName(''); setLibraryError('规格已保存到当前浏览器。'); } catch (error) { setLibraryError(error instanceof Error ? error.message : '保存规格失败。'); } }}>
                  <input aria-label="本机规格名称" maxLength={80} placeholder="给当前清单命名" value={libraryName} onChange={event => setLibraryName(event.target.value)} />
                  <button type="submit" disabled={!rows.length}>保存当前规格</button>
                  {libraryError && <small role="status">{libraryError}</small>}
                </form>
              </div>
              <div className="preset-group">
                <strong>常用单品规格 · 只预填基本尺寸</strong>
                {singlePresets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onLoadPreset(preset);
                      setPresetOpen(false);
                    }}
                  >
                    <span>{preset.label}</span>
                    <small>{preset.containerHint} · {preset.description}</small>
                  </button>
                ))}
              </div>
            </div>}
          </div>}
          {onDownloadTemplate && <button type="button" className="compact-button" onClick={onDownloadTemplate}><Download size={15} />模板</button>}
          {onImportFile && <><button type="button" className="compact-button" onClick={() => fileInputRef.current?.click()}><Upload size={15} />导入 Excel</button><input ref={fileInputRef} className="visually-hidden" type="file" accept=".xlsx" aria-label="选择 Excel 文件" onChange={(event) => { const file = event.target.files?.[0]; if (file) onImportFile(file); event.target.value = ""; }} /></>}
          <span className="section-note">{rows.length} / 30 种</span>
        </div>
      </div>

      <div className="cargo-table" role="table" aria-label="货物清单">
        <div className="cargo-table-head" role="row">
          <span>货物代号/名称</span><span>类型</span><span>长 × 宽 × 高 (cm)</span><span>单重</span><span>数量</span><span>摆放</span><span>叠放</span><span>约束</span><span />
        </div>
        {rows.map((row, index) => (
          <div className="cargo-row" role="row" key={row.id} data-cargo-row={index + 1}>
            <div className="cargo-identity cargo-field" data-label="货物代号/名称">
              <input
                aria-label={`货物代号或名称 ${index + 1}`}
                value={row.sku}
                onChange={(event) => {
                  const value = event.target.value;
                  onChange(rows.map((item, rowIndex) => (
                    rowIndex === index ? { ...item, sku: value, name: value } : item
                  )));
                }}
              />
            </div>
            <label className="cargo-field"><span className="field-title">类型</span><select aria-label={`货物类型 ${row.sku}`} value={row.kind} onChange={(event) => {
              const next = event.target.value as CargoInput["kind"];
              if (next === "pallet") {
                // 一次更新多个字段：update() 基于闭包旧 rows，连续多次调用会互相覆盖
                onChange(rows.map((item, rowIndex) => (
                  rowIndex === index
                    ? { ...item, kind: "pallet", stackable: true, max_layers: 2, max_top_load_kg: 500 }
                    : item
                )));
              } else {
                onChange(rows.map((item, rowIndex) => (
                  rowIndex === index
                    ? { ...item, kind: next, allow_carton_on_top: false }
                    : item
                )));
              }
            }}>
              <option value="carton">散箱</option>
              <option value="pallet">整托</option>
            </select></label>
            <div className="dimension-inputs cargo-field" data-label="长 × 宽 × 高 (cm)">
              {(["length_cm", "width_cm", "height_cm"] as const).map((key, dimensionIndex) => (
                <input key={key} type="number" min="0.1" step="0.1" aria-label={`${["长", "宽", "高"][dimensionIndex]} ${row.sku}`} value={numericValue(row, key)} onChange={(event) => updateNumber(index, key, event.target.value)} onBlur={() => clearNumericDraft(row.id, key)} />
              ))}
            </div>
            <label className="unit-input cargo-field"><span className="field-title">单重</span><input type="number" min="0.01" step="0.01" aria-label={`单重 ${row.sku}`} placeholder={row.weight_kg == null ? "需补充" : undefined} value={numericValue(row, "weight_kg")} onChange={(event) => updateNumber(index, "weight_kg", event.target.value)} onBlur={() => clearNumericDraft(row.id, "weight_kg")} /><span className="unit-suffix">kg</span>{row.weight_kg == null && <span className="pending-weight">需补充重量</span>}</label>
            <label className="cargo-field"><span className="field-title">数量</span><input className="quantity-input" type="number" min="1" step="1" aria-label={`数量 ${row.sku}`} value={numericValue(row, "quantity")} onChange={(event) => updateNumber(index, "quantity", event.target.value)} onBlur={() => clearNumericDraft(row.id, "quantity")} /></label>
            <label className="cargo-field"><span className="field-title">摆放</span><select aria-label={`允许摆放 ${row.sku}`} value={row.orientation_mode} onChange={(event) => update(index, "orientation_mode", event.target.value as CargoInput["orientation_mode"])}>
              <option value="upright">保持正放</option>
              <option value="side">允许侧放</option>
              <option value="any">任意朝向</option>
            </select></label>
            <div className="stack-controls cargo-field" data-label="叠放">
              <label className="toggle-label"><input type="checkbox" checked={row.stackable} onChange={(event) => update(index, "stackable", event.target.checked)} />可叠</label>
              {row.stackable && <label className="mini-input">层<input type="number" min="1" max="100" aria-label={`最大层数 ${row.sku}`} value={numericValue(row, "max_layers")} onChange={(event) => updateNumber(index, "max_layers", event.target.value)} onBlur={() => clearNumericDraft(row.id, "max_layers")} /></label>}
              {(row.stackable || row.kind === "pallet") && <label className="mini-input top-load-input">承重<input type="number" min="0" step="0.1" aria-label={`顶部承重 ${row.sku}`} value={numericValue(row, "max_top_load_kg")} onChange={(event) => updateNumber(index, "max_top_load_kg", event.target.value)} onBlur={() => clearNumericDraft(row.id, "max_top_load_kg")} /><span>kg</span></label>}
            </div>
            <div className="constraint-flags cargo-field" data-label="约束">
              <label className="mini-input">卸货顺序<input type="number" min="0" aria-label={`卸货顺序 ${row.sku}`} value={numericValue(row, "unload_order")} onChange={(event) => updateNumber(index, "unload_order", event.target.value)} onBlur={() => clearNumericDraft(row.id, "unload_order")} title="数字小者先卸，后卸的货物先装进柜头（0=不指定）" /></label>
              <label><input type="checkbox" checked={row.fragile} onChange={(event) => {
                const fragile = event.target.checked;
                onChange(rows.map((item, rowIndex) => (
                  rowIndex === index
                    ? { ...item, fragile, allow_carton_on_top: fragile ? item.allow_carton_on_top : false }
                    : item
                )));
              }} />易碎</label>
              <label><input type="checkbox" checked={row.must_load} onChange={(event) => update(index, "must_load", event.target.checked)} />必装</label>
              {row.kind === "pallet" && row.fragile && <label title="只有包装和托盘经现场确认能够承受散箱重量时才勾选"><input type="checkbox" checked={Boolean(row.allow_carton_on_top)} onChange={(event) => update(index, "allow_carton_on_top", event.target.checked)} />确认顶部可放散箱</label>}
            </div>
            <button type="button" className="icon-button danger" aria-label={`删除 ${row.sku}`} title="删除货物" onClick={() => onChange(rows.filter((_, rowIndex) => rowIndex !== index))}>
              <Trash2 size={17} />
            </button>
          </div>
        ))}
      </div>

      <button type="button" className="add-cargo-button" onClick={() => onChange([...rows, createCargo()])} disabled={rows.length >= 30}>
        <Plus size={17} /> 添加货物
      </button>
    </section>
  );
}
