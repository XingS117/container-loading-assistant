import type { CargoInput, OrientationMode } from "../types";

export const EXCEL_HEADERS = [
  "SKU",
  "货物名称",
  "类型",
  "长(cm)",
  "宽(cm)",
  "高(cm)",
  "单重(kg)",
  "数量",
  "摆放方式",
  "可叠放",
  "最大层数",
  "顶部承重(kg)",
  "易碎",
  "本柜必装",
] as const;

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function numberValue(value: unknown, column: string, allowZero = false): number {
  const parsed = Number(value);
  if (!text(value) || !Number.isFinite(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) {
    throw new Error(`${column} 必须是${allowZero ? '大于等于' : '大于'} 0 的数字`);
  }
  return parsed;
}

function booleanValue(value: unknown, column: string): boolean {
  const normalized = text(value).toLowerCase();
  if (["是", "yes", "true", "1", "y"].includes(normalized)) return true;
  if (["否", "no", "false", "0", "n"].includes(normalized)) return false;
  throw new Error(`${column} 只能填写“是”或“否”`);
}

function orientationMode(value: unknown): OrientationMode {
  const normalized = text(value);
  if (normalized === "保持正放") return "upright";
  if (normalized === "允许侧放") return "side";
  if (normalized === "任意朝向") return "any";
  throw new Error("摆放方式只能填写“保持正放”“允许侧放”或“任意朝向”");
}

function integerValue(value: unknown, column: string): number {
  const parsed = numberValue(value, column);
  if (!Number.isInteger(parsed)) throw new Error(`${column} 必须是整数`);
  return parsed;
}

export interface ExcelIssue { row: number; column: string; message: string }
export interface ExcelReport { rows: CargoInput[]; issues: ExcelIssue[]; conversions: string[]; rowCount: number }
const units: Record<string, { unit: string; factor: number }> = {
  mm: { unit: 'mm', factor: .1 }, '毫米': { unit: 'mm', factor: .1 },
  cm: { unit: 'cm', factor: 1 }, '厘米': { unit: 'cm', factor: 1 },
  m: { unit: 'm', factor: 100 }, '米': { unit: 'm', factor: 100 },
  g: { unit: 'g', factor: .001 }, '克': { unit: 'g', factor: .001 },
  kg: { unit: 'kg', factor: 1 }, '千克': { unit: 'kg', factor: 1 }, '公斤': { unit: 'kg', factor: 1 },
  t: { unit: 't', factor: 1000 }, '吨': { unit: 't', factor: 1000 },
};

const requiredHeaders = ['SKU', '长(cm)', '宽(cm)', '高(cm)', '单重(kg)', '数量'] as const;
const headerAliases: Record<string, string> = {
  sku: 'SKU', 'productcode': 'SKU', '产品编号': 'SKU', '货号': 'SKU', '商品编码': 'SKU',
  '产品名称': '货物名称', '商品名称': '货物名称', '品名': '货物名称',
  length: '长(cm)', '长度': '长(cm)', '箱长': '长(cm)', '外箱长': '长(cm)', '货长': '长(cm)',
  width: '宽(cm)', '宽度': '宽(cm)', '箱宽': '宽(cm)', '外箱宽': '宽(cm)', '货宽': '宽(cm)',
  height: '高(cm)', '高度': '高(cm)', '箱高': '高(cm)', '外箱高': '高(cm)', '货高': '高(cm)',
  '重量': '单重(kg)', '毛重': '单重(kg)', '每件重量': '单重(kg)', '单件重量': '单重(kg)',
  '件数': '数量', '箱数': '数量', '托数': '数量', pcs: '数量', qty: '数量',
  '箱型': '类型', '货物类型': '类型', '包装类型': '类型',
  '可堆叠': '可叠放', '是否可叠': '可叠放', '叠放': '可叠放',
  '必装': '本柜必装', '必须装入': '本柜必装', '易碎品': '易碎',
};

function canonicalHeader(value: unknown): { name: string; factor: number; unit?: string } {
  const normalized = text(value).toLowerCase().replaceAll('（', '(').replaceAll('）', ')')
    .replace(/[\s_\-]/g, '').replace(/\.(?:\d+)?$/, '');
  const unitOf = (name: string) => name.endsWith('(cm)') ? 'cm' : name.endsWith('(kg)') ? 'kg' : undefined;
  if (headerAliases[normalized]) { const name = headerAliases[normalized]; return { name, factor: 1, unit: unitOf(name) }; }
  if (EXCEL_HEADERS.includes(normalized as typeof EXCEL_HEADERS[number]) || normalized === '卸货顺序') return { name: normalized, factor: 1, unit: unitOf(normalized) };
  const bases: Record<string, string> = { '长':'长', '宽':'宽', '高':'高', '单重':'单重', length:'长', len:'长', '长度':'长', '箱长':'长', '外箱长':'长', '货长':'长', width:'宽', wid:'宽', '宽度':'宽', '箱宽':'宽', '外箱宽':'宽', '货宽':'宽', height:'高', hei:'高', '高度':'高', '箱高':'高', '外箱高':'高', '货高':'高', weight:'单重', grossweight:'单重', '重量':'单重', '毛重':'单重', '单件重量':'单重', '每件重量':'单重', topload:'顶部承重', '顶部载荷':'顶部承重', '上层承重':'顶部承重' };
  const explicit = normalized.match(/^(.+)\((mm|毫米|cm|厘米|m|米|g|克|kg|千克|公斤|t|吨)\)$/);
  const baseName = explicit?.[1] ?? normalized;
  const base = bases[baseName];
  if (!base) return { name: normalized, factor: 1 };
  const dimension = ['长', '宽', '高'].includes(base);
  const unit = explicit?.[2]?.toLowerCase() ?? (dimension ? 'cm' : 'kg');
  const mapping = units[unit];
  if (!mapping || !(dimension ? ['mm', 'cm', 'm'].includes(mapping.unit) : ['g', 'kg', 't'].includes(mapping.unit))) return { name: base + '(' + unit + ')', factor: Number.NaN, unit: mapping?.unit };
  return { name: base + '(' + (dimension ? 'cm' : 'kg') + ')', factor: mapping.factor, unit: mapping.unit };
}

export function inspectCargoMatrix(matrix: unknown[][]): ExcelReport {
  const report: ExcelReport = { rows: [], issues: [], conversions: [], rowCount: 0 };
  const add = (row: number, column: string, message: string) => report.issues.push({ row, column, message });
  if (!matrix.length) { add(1, '工作表', 'Excel 文件没有内容'); return report; }
  const columns = new Map<string, { index: number; unit?: string; factor: number }>();
  matrix[0].forEach((value, index) => {
    const header = text(value).replaceAll('（', '(').replaceAll('）', ')').replace(/\s/g, '');
    const parsed = canonicalHeader(header);
    const canonical = parsed.name;
    const factor = parsed.factor;
    const unit = parsed.unit;
    if (!Number.isFinite(factor)) { add(1, header, '不支持的单位，请使用 mm/cm/m 或 g/kg/t'); return; }
    if (parsed.unit && factor !== 1) report.conversions.push(`${header} → ${canonical}（数值 × ${factor}）`);
    if (![...EXCEL_HEADERS, '卸货顺序'].includes(canonical as typeof EXCEL_HEADERS[number])) return;
    if (columns.has(canonical)) add(1, canonical, '同一字段重复，请只保留一列');
    else columns.set(canonical, { index, factor, unit });
  });
  for (const header of requiredHeaders) if (!columns.has(header)) add(1, header, `缺少必需列：${header}`);
  if (report.issues.length) return report;
  const rows: CargoInput[] = [];
  matrix.slice(1).forEach((row, index) => {
    if (!row?.some(value => text(value))) return;
    report.rowCount++;
    const line = index + 2;
    const value = (header: string) => { const column = columns.get(header); return column ? row[column.index] : undefined; };
    const read = <T,>(header: string, parse: (v: unknown) => T, fallback: T): T => {
      try { return parse(value(header)); }
      catch (e) { add(line, header, e instanceof Error ? e.message : '无效数据'); return fallback; }
    };
    const measure = (header: string, zero = false) => read(header, raw => {
      const col = columns.get(header)!;
      const match = text(raw).match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z\u4e00-\u9fff]+)?$/i);
      if (!match) throw new Error('请填写数值，不接受公式或无法识别的文本');
      if (match[2] && units[match[2].toLowerCase()]?.unit !== col.unit) throw new Error('单元格单位与列头单位不一致');
      const result = numberValue(match[1], header, zero) * col.factor;
      const precision = header.endsWith('(cm)') ? 10 : 1000;
      if ((!zero && Math.round(result * precision) < 1) || !Number.isFinite(result) || !Number.isSafeInteger(Math.round(result * precision)) || Math.abs(result * precision - Math.round(result * precision)) > .000001) throw new Error(`必须精确到整数${precision === 10 ? '毫米' : '克'}，请核对数值`);
      return Math.round(result * precision) / precision;
    }, 0);
    const stackable = columns.has('可叠放') ? read('可叠放', v => booleanValue(v, '可叠放'), false) : true;
    const sku = read('SKU', v => { if (!text(v)) throw new Error('SKU 不能为空'); return text(v); }, '');
    const kind = columns.has('类型') ? read('类型', v => { if (!['散箱', '整托'].includes(text(v))) throw new Error('类型只能填写“散箱”或“整托”'); return text(v) === '整托' ? 'pallet' as const : 'carton' as const; }, 'carton') : 'carton';
    const quantity = read('数量', v => { const n = integerValue(v, '数量'); if (n > 5000) throw new Error('单次最多支持 5000 件'); return n; }, 0);
    const layers = stackable && columns.has('最大层数') ? read('最大层数', v => { const n = integerValue(v, '最大层数'); if (n > 100) throw new Error('最大层数不能超过 100'); return n; }, 1) : stackable ? 2 : 1;
    rows.push({
      id: `cargo_excel_${index + 1}_${sku.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
      sku,
      name: text(value("货物名称")) || sku,
      kind,
      length_cm: measure('长(cm)'), width_cm: measure('宽(cm)'), height_cm: measure('高(cm)'), weight_kg: measure('单重(kg)'),
      quantity,
      orientation_mode: columns.has('摆放方式') ? read('摆放方式', orientationMode, 'upright') : 'upright',
      stackable,
      max_layers: columns.has('最大层数') && stackable ? layers : stackable ? 2 : 1,
      max_top_load_kg: columns.has('顶部承重(kg)') && (stackable || kind === 'pallet') ? measure('顶部承重(kg)', true) : 0,
      fragile: columns.has('易碎') ? read('易碎', v => booleanValue(v, '易碎'), false) : false,
      must_load: columns.has('本柜必装') ? read('本柜必装', v => booleanValue(v, '本柜必装'), false) : false,
      unload_order: columns.has('卸货顺序') ? read('卸货顺序', v => { const n = numberValue(v, '卸货顺序', true); if (!Number.isSafeInteger(n)) throw new Error('卸货顺序必须是非负整数'); return n; }, 0) : 0,
    });
  });
  if (!rows.length) add(1, '货物', '没有货物数据，请在表头下填写货物');
  if (rows.length > 30) add(1, '货物种类', '单次最多支持 30 种货物，请拆分订单');
  if (rows.reduce((sum, r) => sum + r.quantity, 0) > 5000) add(1, '总数量', '单次最多支持 5000 件货物，请拆分订单');
  if (!report.issues.length) report.rows = rows;
  return report;
}

export function cargoRowsFromMatrix(matrix: unknown[][]): CargoInput[] {
  const report = inspectCargoMatrix(matrix);
  if (report.issues.length) throw new Error(report.issues.map(i => `第 ${i.row} 行 ${i.column}：${i.message}`).join('\n'));
  return report.rows;
}

export function inspectCargoText(source: string): ExcelReport {
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const report: ExcelReport = { rows: [], issues: [], conversions: [], rowCount: lines.length };
  const rows: CargoInput[] = [];
  if (!lines.length) return { ...report, issues: [{ row: 1, column: '文本', message: '请粘贴表格行，或输入每行一条货物描述。' }] };
  const delimiter = lines[0].includes('\t') ? '\t' : lines[0].includes(',') ? ',' : null;
  if (delimiter) {
    const matrix = lines.map(line => line.split(delimiter).map(cell => cell.trim().replace(/^"|"$/g, '')));
    const pasted = inspectCargoMatrix(matrix);
    if (!pasted.issues.length || matrix[0].some(cell => canonicalHeader(cell).name === 'SKU')) return pasted;
  }
  lines.forEach((line, index) => {
    const normalizedLine = line.replaceAll('，', ',').replaceAll('；', ';');
    const match = normalizedLine.match(/^(.+?)\s+(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|毫米|cm|厘米|m|米)(?:\s+|[,;]\s*)(.+)$/i);
    if (!match) { report.issues.push({ row: index + 1, column: '货物描述', message: '格式示例：SKU-A 60×40×30 cm，18 kg，100 件，散箱。' }); return; }
    const [, label, first, second, third, rawUnit, details] = match;
    const unit = units[rawUnit.toLowerCase()];
    const dimensions = [first, second, third].map(value => Number(value) * unit.factor);
    const weightMatch = details.match(/(\d+(?:\.\d+)?)\s*(g|克|kg|千克|公斤|t|吨)/i);
    const quantityMatch = details.match(/(?<![\d.])(\d+)\s*(件|箱|托|个|pcs|pc|ctn|pallets?)(?![a-z])/i);
    if (!weightMatch || !quantityMatch) {
      const fractionalQuantity = /(?<![\d.])\d+\.\d+\s*(?:件|箱|托|个|pcs|pc|ctn|pallets?)(?![a-z])/i.test(details);
      report.issues.push({ row: index + 1, column: '货物描述', message: fractionalQuantity ? '数量必须是正整数，请勿使用小数。' : '请填写带单位的重量和数量，例如 18 kg、100 件。' });
      return;
    }
    const weight = units[weightMatch[2].toLowerCase()];
    const quantity = Number(quantityMatch[1]);
    const weightKg = Number(weightMatch[1]) * weight.factor;
    if (!Number.isFinite(weightKg) || weightKg <= 0 || Math.abs(weightKg * 1000 - Math.round(weightKg * 1000)) > .000001) {
      report.issues.push({ row: index + 1, column: '货物描述', message: '重量必须大于 0，并精确到整数克。' });
      return;
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 5000) {
      report.issues.push({ row: index + 1, column: '货物描述', message: '数量必须是 1 至 5000 的整数。' });
      return;
    }
    const normalized = details.toLowerCase();
    const kind = /整托|托盘|pallet/.test(normalized) ? 'pallet' : 'carton';
    const nonStackable = /(?:不可|不能|不得|不|禁止|严禁)\s*(?:堆?叠|叠放|叠层)|non[- ]?stackable|not\s+stackable/i.test(details);
    const positiveStackable = /(?:可堆叠|可叠放|可叠|stackable)/i.test(details);
    const layersMatch = details.match(/(?:最多|最大)\s*(\d+)\s*层|最大层数\s*[:：]?\s*(\d+)/);
    const topLoadMatch = details.match(/(?:顶部|上层)(?:最大)?承重\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(g|克|kg|千克|公斤|t|吨)/i);
    const maxLayers = nonStackable ? 1 : Number(layersMatch?.[1] ?? layersMatch?.[2] ?? 2);
    const maxTopLoad = nonStackable ? 0 : topLoadMatch ? Number(topLoadMatch[1]) * units[topLoadMatch[2].toLowerCase()].factor : 0;
    if (!nonStackable && (!Number.isInteger(maxLayers) || maxLayers < 1 || maxLayers > 100)) {
      report.issues.push({ row: index + 1, column: '货物描述', message: '最大层数必须是 1 至 100 的整数。' });
      return;
    }
    if (!Number.isFinite(maxTopLoad) || maxTopLoad < 0) {
      report.issues.push({ row: index + 1, column: '货物描述', message: '顶部承重必须是非负重量，例如 20 kg。' });
      return;
    }
    if (!nonStackable && !positiveStackable && !layersMatch && !topLoadMatch) {
      report.conversions.push(`第 ${index + 1} 行未注明叠放条件，已按可叠 2 层、顶部承重 0 kg 处理，请核对。`);
    }
    rows.push({
      id: 'cargo_text_' + index + '_' + label.replace(/[^a-z0-9_-]/gi, '_'),
      sku: label.trim(),
      name: label.trim(),
      kind,
      length_cm: dimensions[0],
      width_cm: dimensions[1],
      height_cm: dimensions[2],
      weight_kg: weightKg,
      quantity,
      orientation_mode: 'upright',
      stackable: !nonStackable,
      max_layers: maxLayers,
      max_top_load_kg: maxTopLoad,
      fragile: /易碎|fragile/.test(normalized),
      must_load: /必装|必须装|must.load/.test(normalized),
      unload_order: 0,
    });
  });
  if (rows.length > 30) report.issues.push({ row: 1, column: '货物种类', message: '单次最多支持 30 种货物，请拆分订单' });
  if (rows.reduce((sum, row) => sum + row.quantity, 0) > 5000) report.issues.push({ row: 1, column: '总数量', message: '单次最多支持 5000 件货物，请拆分订单' });
  if (!report.issues.length) report.rows = rows;
  return report;
}

export async function readCargoExcelReport(file: File): Promise<ExcelReport> {
  if (file.size > 10 * 1024 * 1024) throw new Error('Excel 文件不能超过 10 MB，请移除无关工作表后重试');
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await file.arrayBuffer());
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new Error("Excel 文件没有工作表");
  if (worksheet.rowCount > 10000 || worksheet.columnCount > 100) throw new Error('工作表范围过大，请仅保留货物数据后重试');
  const matrix: unknown[][] = [];
  worksheet.eachRow({ includeEmpty: true }, (row) => {
    const values = row.values as unknown[];
    matrix.push(values.slice(1).map((value) => {
      if (value && typeof value === "object" && "text" in value) return (value as { text: string }).text;
      return value;
    }));
  });
  return inspectCargoMatrix(matrix);
}

export async function readCargoExcel(file: File): Promise<CargoInput[]> {
  const report = await readCargoExcelReport(file);
  if (report.issues.length) throw new Error(report.issues.map(i => `第 ${i.row} 行 ${i.column}：${i.message}`).join('\n'));
  return report.rows;
}

export async function downloadCargoTemplate(): Promise<void> {
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("货物清单");
  worksheet.addRow([...EXCEL_HEADERS]);
  worksheet.addRow(["SKU-001", "标准纸箱", "散箱", 60, 40, 40, 18, 100, "保持正放", "是", 5, 90, "否", "否"]);
  worksheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  worksheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF17211D" } };
  worksheet.columns.forEach((column) => { column.width = 16; });
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer as ArrayBuffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "装柜方案助手-货物导入模板.xlsx";
  link.click();
  URL.revokeObjectURL(url);
}
