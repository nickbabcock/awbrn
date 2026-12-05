import { describe, expect, it } from "vitest";
import { handPlannerFile, isMovePlannerText, takePlannerFile } from "./planner_handoff.ts";

describe("a planner file chosen on the replay page", () => {
  it("is told apart from a replay archive", () => {
    expect(isMovePlannerText('{"buildingsState":{},"unitsState":{},"plannerName":"x"}')).toBe(true);
    expect(isMovePlannerText('{"version":1,"actions":[]}')).toBe(false);
    expect(isMovePlannerText("[1, 2]")).toBe(false);
    expect(isMovePlannerText("PK\u0003\u0004")).toBe(false);
  });

  it("is handed to the planner once", () => {
    const file = new File(["{}"], "plan.json");
    handPlannerFile(file);
    expect(takePlannerFile()).toBe(file);
    expect(takePlannerFile()).toBeNull();
  });
});
