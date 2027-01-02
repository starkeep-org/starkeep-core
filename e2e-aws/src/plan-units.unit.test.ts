import { expect, it } from "vitest";
import { unitsOfPlan } from "./plan-units.js";

it("the units of a plan are its total, and a plan without units fails", () => {
  const plan = "Statement DPU Estimate:\n  Compute: 0.00100 DPU\n  Total: 0.00161 DPU";
  expect(unitsOfPlan(plan)).toBe(0.00161);
  expect(() => unitsOfPlan("Index Only Scan using x")).toThrow("names no units");
});
