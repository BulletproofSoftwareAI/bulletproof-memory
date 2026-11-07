// The single skip seam for memory-polarity tests (spec rev 3.6 section 9, QA-2).
// Normally a missing prerequisite skips the test through ctx.skip(). Under the
// strict QA profile (POLARITY_QA_STRICT=1) every allowed skip becomes a failure,
// so a green strict run proves every prerequisite was present.

export interface SkipContext {
  skip: (note?: string) => void;
}

export function isPolarityStrict(): boolean {
  return process.env.POLARITY_QA_STRICT === "1";
}

export function skipUnless(ctx: SkipContext, cond: unknown, reason: string): void {
  if (cond) return;
  if (isPolarityStrict()) throw new Error(`strict profile: ${reason}`);
  ctx.skip(reason);
}
