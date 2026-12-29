import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { CargoTable } from "./CargoTable";
import { createCargo } from "../lib/cargo";


test("adds and removes cargo rows", async () => {
  const onChange = vi.fn();
  const rows = [createCargo("A-001")];
  const { rerender } = render(<CargoTable rows={rows} onChange={onChange} />);

  await userEvent.click(screen.getByRole("button", { name: "添加货物" }));
  expect(onChange).toHaveBeenCalledWith(expect.arrayContaining([rows[0], expect.any(Object)]));

  rerender(<CargoTable rows={rows} onChange={onChange} />);
  await userEvent.click(screen.getByRole("button", { name: "删除 A-001" }));
  expect(onChange).toHaveBeenCalledWith([]);
});

test("allows replacing a numeric value after clearing the field", async () => {
  const onChange = vi.fn();
  const rows = [createCargo("A-001")];
  render(<CargoTable rows={rows} onChange={onChange} />);

  const weightInput = screen.getByRole("spinbutton", { name: "单重 A-001" });
  await userEvent.clear(weightInput);
  expect(weightInput).toHaveValue(null);

  await userEvent.type(weightInput, "12.5");
  expect(onChange).toHaveBeenLastCalledWith([
    expect.objectContaining({ weight_kg: 12.5 }),
  ]);
});

test("uses one cargo label and keeps legacy sku and name fields synchronized", async () => {
  const onChange = vi.fn();
  const rows = [createCargo("A-001")];
  render(<CargoTable rows={rows} onChange={onChange} />);

  const labelInput = screen.getByRole("textbox", { name: "货物代号或名称 1" });
  expect(screen.queryByRole("textbox", { name: "货物名称 1" })).not.toBeInTheDocument();

  fireEvent.change(labelInput, { target: { value: "Q1" } });

  expect(onChange).toHaveBeenLastCalledWith([
    expect.objectContaining({ sku: "Q1", name: "Q1" }),
  ]);
});

test('clearing dimensions invalidates the draft instead of keeping old values', async () => {
  const onChange = vi.fn();
  render(<CargoTable rows={[createCargo('A')]} onChange={onChange} />);
  await userEvent.clear(screen.getByLabelText('长 A'));
  expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({length_cm:0})]);
});

test('asks for explicit confirmation before cartons may sit on a fragile pallet', async () => {
  const onChange = vi.fn();
  const pallet = { ...createCargo('P1'), kind: 'pallet' as const, fragile: true };
  render(<CargoTable rows={[pallet]} onChange={onChange} />);

  const confirm = screen.getByRole('checkbox', { name: '确认顶部可放散箱' });
  expect(confirm).not.toBeChecked();
  await userEvent.click(confirm);
  expect(onChange).toHaveBeenLastCalledWith([
    expect.objectContaining({ fragile: true, allow_carton_on_top: true }),
  ]);
});
