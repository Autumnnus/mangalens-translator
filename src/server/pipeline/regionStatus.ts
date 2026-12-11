import { Region, RegionStatus } from "@/layout/types";
import { ProcessingMetadata } from "@/types";
import { stillHasKinship } from "@/layout/kinship";

/**
 * Per-region pipeline status helpers. Pure, so the pipeline, the renderer's
 * apply step and tests share them without a database.
 */

/** A status object without empty fields; undefined when nothing is set. */
export const compactStatus = (status: RegionStatus): RegionStatus | undefined => {
  const entries = Object.entries(status).filter(([, value]) => value !== undefined && value !== "");
  return entries.length ? (Object.fromEntries(entries) as RegionStatus) : undefined;
};

/** Regions that still need the user, for the page card. */
export const countAttention = (regions: Region[]): ProcessingMetadata["attention"] => {
  const open = regions.filter((region) => !region.hidden && !region.translatedText.trim());
  const counts = {
    unread: open.filter((region) => region.status?.reading === "unread").length,
    refused: open.filter((region) => region.status?.reading !== "unread" && region.status?.translation === "refused").length,
    failed: open.filter((region) => region.status?.reading !== "unread" && region.status?.translation === "failed").length,
    mt: regions.filter((region) => region.status?.translation === "mt").length,
    kinship: regions.filter((region) => !region.hidden && stillHasKinship(region.translatedText, region.status?.kinship)).length,
  };
  return counts.unread + counts.refused + counts.failed + counts.mt + counts.kinship > 0 ? counts : undefined;
};
