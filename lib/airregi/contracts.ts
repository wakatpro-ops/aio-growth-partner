import { z } from "zod";

// AIOb's internal representation, NOT an invented Airレジ response schema.
// The official provider adapter must map the verified API specification here.
const money = z.number().int().nonnegative().max(999_999_999_999);
const id = z.string().trim().min(1).max(160);
const instant = z.string().datetime({ offset: true }).transform(value => new Date(value).toISOString());
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).refine(value => {
  const parsed = new Date(value + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
const receipt = z.object({
  sourceId: id,
  revisionAt: instant,
  businessDate: day,
  occurredAt: instant,
  kind: z.enum(["sale", "refund", "void"]),
  amountMinor: money,
  taxMinor: money,
  discountMinor: money.default(0),
  paymentMethod: z.string().trim().max(100).default("未設定"),
  // Service fees / order-level adjustments must be mapped explicitly.
  adjustmentMinor: z.number().int().min(-999_999_999_999).max(999_999_999_999).default(0),
  items: z.array(z.object({
    sourceItemId: id,
    name: z.string().trim().min(1).max(300),
    category: z.string().trim().max(150).nullable().default(null),
    quantity: z.number().positive().max(100_000).refine(value => Math.abs(value * 1000 - Math.round(value * 1000)) < 0.000001),
    unitPriceMinor: money,
    amountMinor: money,
    taxMinor: money.default(0),
    discountMinor: money.default(0)
  }).strict()).max(500)
}).strict();
export const transactionSchema = receipt.superRefine((value, ctx) => {
  if (value.taxMinor > value.amountMinor) ctx.addIssue({ code: "custom", message: "tax exceeds sale" });
  if (value.items.some(item => item.taxMinor > item.amountMinor)) ctx.addIssue({ code: "custom", message: "item tax exceeds sale" });
  if (new Set(value.items.map(item => item.sourceItemId)).size !== value.items.length) ctx.addIssue({ code: "custom", message: "duplicate item identity" });
  if (value.items.length && value.items.reduce((sum, item) => sum + item.amountMinor, value.adjustmentMinor) !== value.amountMinor) {
    ctx.addIssue({ code: "custom", message: "item total does not reconcile" });
  }
}).transform(value => ({ ...value, items: [...value.items].sort((a, b) => a.sourceItemId.localeCompare(b.sourceItemId, "en")) }));
// A verified tax-inclusive breakdown is not a per-item tax allocation.
const grossReceipt = receipt.extend({
  kind: z.enum(["sale", "refund"]), items: z.array(z.never()).max(0),
  discountMinor: z.literal(0), adjustmentMinor: z.literal(0),
  grossItems: z.array(z.object({
    sourceItemId: id, name: z.string().trim().min(1).max(300),
    category: z.string().trim().max(150).nullable(),
    quantity: z.number().int().min(1).max(9999), unitPriceMinor: money, amountMinor: money
  }).strict()).min(1).max(500)
}).strict().superRefine(({ grossItems, amountMinor, taxMinor }, ctx) => {
  if (taxMinor > amountMinor || new Set(grossItems.map(i => i.sourceItemId)).size !== grossItems.length ||
      grossItems.some(i => i.quantity * i.unitPriceMinor !== i.amountMinor) ||
      grossItems.reduce((sum, i) => sum + i.amountMinor, 0) !== amountMinor) {
    ctx.addIssue({ code: "custom", message: "invalid gross breakdown" });
  }
}).transform(value => ({ ...value, grossItems: [...value.grossItems].sort((a, b) => a.sourceItemId.localeCompare(b.sourceItemId, "en")) }));

export const pageSchema = z.object({
  historyGap: z.object({ from: instant, until: instant }).strict()
    .refine(gap => Date.parse(gap.from) < Date.parse(gap.until)).optional(),
  externalStoreId: id,
  transactions: z.array(z.union([transactionSchema, grossReceipt, z.object({
    sourceId: id, revisionAt: instant, businessDate: day, occurredAt: instant,
    kind: z.enum(["sale", "refund"]), amountMinor: money,
    taxMinor: z.null(), discountMinor: z.null(),
    paymentMethod: z.string().trim().max(100), adjustmentMinor: z.literal(0),
    items: z.array(z.never()).max(0),
    detailsStatus: z.literal("unconfirmed"),
    reviewReason: z.literal("provider_financial_details_unavailable")
  }).strict()])).max(1000),
  nextCursor: z.string().min(1).max(2000).nullable(),
  watermark: instant.nullable()
}).strict().refine(page => !page.historyGap || page.nextCursor !== null);
export type AirRegiTransaction = z.infer<typeof pageSchema>["transactions"][number];
export type AirRegiPage = z.infer<typeof pageSchema>;
export type AirRegiCredentials = { apiKey: string; apiToken: string };
export type AirRegiAdapter = {
  specificationVersion: string;
  minimumIntervalSeconds: number;
  // Globally scoped identity, including account scope if provider IDs are local.
  probe(credentials: AirRegiCredentials, signal: AbortSignal): Promise<{ externalStoreId: string; name: string }>;
  readPage(input: { credentials: AirRegiCredentials; externalStoreId: string; cursor: string | null; watermark: string | null; signal: AbortSignal }): Promise<unknown>;
};
