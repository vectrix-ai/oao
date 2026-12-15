import { isBoxdRegion, type BoxdRegion } from "@oao/contracts";

export const boxdRegionLabels: Record<BoxdRegion, string> = {
  fra: "Frankfurt, Germany (EU)",
  nyc: "New York, United States (US)",
};

export function boxdRegionLabel(target: string | null) {
  return target && isBoxdRegion(target)
    ? boxdRegionLabels[target]
    : "Unknown region";
}
