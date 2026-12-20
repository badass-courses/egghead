// Independent examples in cents. Four months spans the first monthly and
// quarterly renewals, but ends before an annual plan bills again.
const plans = [
  { interval: "monthly", subtotal: 2500, fixed: 1501, percent: 2000, ppp: 1375 },
  { interval: "quarterly", subtotal: 7000, fixed: 6001, percent: 5600, ppp: 3850 },
  { interval: "annual", subtotal: 15000, fixed: 14001, percent: 12000, ppp: 8250 },
] as const;
const durations = [
  { kind: "once" },
  { kind: "repeating", months: 4 },
  { kind: "forever" },
] as const;

export const offers = plans.flatMap((plan) =>
  durations.flatMap((duration) =>
    (["fixed", "percent", "ppp"] as const).flatMap((kind) => {
      if (kind === "ppp" && duration.kind !== "forever") return [];
      const coupon = kind + "-" + duration.kind;
      const selection = kind === "ppp" ? "ppp" : "coupon:" + coupon;
      const amount =
        kind === "fixed" ? { amountOffCents: 999 } : { percentOff: kind === "ppp" ? 45 : 20 };
      const renewsAtFullPrice =
        duration.kind === "once" || (duration.kind === "repeating" && plan.interval === "annual");
      return [
        {
          row: { coupon, selection, interval: plan.interval, duration, amount, expiresAt: null },
          country: kind === "ppp" ? "SK" : "US",
          query: kind === "ppp" ? { ppp: "1" } : { coupon },
          subtotal: plan.subtotal,
          first: plan[kind],
          renewal: renewsAtFullPrice ? plan.subtotal : plan[kind],
        },
      ];
    }),
  ),
);
