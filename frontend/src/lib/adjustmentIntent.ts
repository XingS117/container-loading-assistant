export interface AdjustmentIntent {
  kind: 'compact_center' | 'reduce_cargo' | 'lock_cargo' | 'balance' | 'door_space' | 'unknown';
  label: string;
  cargo?: string;
  quantity?: number;
}

export function parseAdjustmentIntent(text: string): AdjustmentIntent {
  const value = text.trim();
  const quantity = value.match(/(?:少装|减少|减掉)\s*(\d+)\s*件/);
  const cargo = value.match(/(?:锁定|固定|保留)\s*([\w-]+)/);
  if (quantity) return { kind: 'reduce_cargo', label: '建议允许少装 ' + quantity[1] + ' 件', quantity: Number(quantity[1]) };
  if (cargo) return { kind: 'lock_cargo', label: '建议锁定 ' + cargo[1] + '，再进行局部重算', cargo: cargo[1] };
  if (/柜门|门端|开门/.test(value)) return { kind: 'door_space', label: '建议优先检查强制门端预留与柜门通道' };
  if (/重心|配平|偏重/.test(value)) return { kind: 'balance', label: '建议切换重心稳妥方案并检查柜长分段载荷' };
  if (/中间|集中|连续|空隙|紧凑/.test(value)) return { kind: 'compact_center', label: '建议执行中部集中和空隙局部优化' };
  return { kind: 'unknown', label: '已记录文字，请选择具体货物或进入人工调整' };
}
