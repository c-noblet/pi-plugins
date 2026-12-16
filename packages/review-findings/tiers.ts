/**
 * Attention tiers: how much of the Owner's attention an item deserves. Pure, no I/O.
 *   decide: critical / high severity, red lane, or a sensitive zone: the Owner must look at it, never bulk-ignored.
 *   skim:   medium severity: a quick read.
 *   auto:   low / info severity: safe to ignore in bulk.
 */
import type { Finding } from "./schema.ts";

export const TIERS = ["decide", "skim", "auto"] as const;
export type Tier = (typeof TIERS)[number];

export type TierCounts = Record<Tier, number>;

/** A zone whose name starts a word with one of these is sensitive (case-insensitive: `Auth`, `payments`, `data-loss`). */
export const SENSITIVE_ZONE_KEYWORDS = [
  "auth",
  "acl",
  "permission",
  "money",
  "payment",
  "billing",
  "security",
  "crypto",
  "secret",
  "kyc",
  "pii",
  "privacy",
  "legal",
  "migration",
  "data loss",
] as const;

export const TIER_LABELS: Readonly<Record<Tier, string>> = {
  decide: "To decide",
  skim: "To skim",
  auto: "Auto-ignorable",
};

/** Minutes of attention estimated per undecided item of each tier. */
export const TIER_MINUTES: Readonly<Record<Tier, number>> = { decide: 2, skim: 0.5, auto: 0 };

const SENSITIVE_ZONE = new RegExp(`(?:^|[^a-z0-9])(?:${SENSITIVE_ZONE_KEYWORDS.join("|")})`);

export function isSensitiveZone(zone: string | undefined): boolean {
  return zone !== undefined && SENSITIVE_ZONE.test(zone.toLowerCase().replace(/[_\-./\s]+/g, " "));
}

export function tierOf(finding: Pick<Finding, "severity" | "lane" | "zone">): Tier {
  if (
    finding.severity === "critical" ||
    finding.severity === "high" ||
    finding.lane === "red" ||
    isSensitiveZone(finding.zone)
  ) {
    return "decide";
  }
  return finding.severity === "medium" ? "skim" : "auto";
}

export const tierRank = (tier: Tier): number => TIERS.indexOf(tier);

/** Whole minutes left for these undecided items, rounded up. */
export function estimateMinutes(counts: TierCounts): number {
  return Math.ceil(TIERS.reduce((total, tier) => total + counts[tier] * TIER_MINUTES[tier], 0));
}

/** `3 to decide · 4 to skim · 2 auto · ~8 min left` (the `~` part is hidden at 0). */
export function budgetLine(counts: TierCounts): string {
  const minutes = estimateMinutes(counts);
  const base = `${counts.decide} to decide · ${counts.skim} to skim · ${counts.auto} auto`;
  return minutes > 0 ? `${base} · ~${minutes} min left` : base;
}
