export interface Price { in: number; out: number }
export interface Usage { in: number; out: number }

/** Default prices, USD per 1M tokens. */
export const DEFAULT_PRICES: Record<string, Price> = {
  'llama-3.2-3b': { in: 0.15, out: 0.6 },
  'qwen-4-35b-a3b': { in: 0.04, out: 0.3 },
};

/** Charged for a model with no listed price: deliberately high, so unknown models cannot overspend quietly. */
export const UNKNOWN_PRICE: Price = { in: 3, out: 15 };

export class BudgetExceeded extends Error {
  constructor(readonly spent: number, readonly cap: number) {
    super(`budget exceeded: $${spent.toFixed(6)} > $${cap.toFixed(6)}`);
    this.name = 'BudgetExceeded';
  }
}

export class Budget {
  private total = 0;
  private warned = new Set<string>();

  constructor(
    readonly capUsd: number,
    private prices: Record<string, Price> = DEFAULT_PRICES,
  ) {}

  /** Adds the cost of `usage` and returns it. Throws BudgetExceeded once the total passes the cap. */
  charge(model: string, usage: Usage): number {
    let p = this.prices[model];
    if (!p) {
      if (!this.warned.has(model)) {
        this.warned.add(model);
        console.warn(`[ferrata] no price for model "${model}"; charging $${UNKNOWN_PRICE.in}/$${UNKNOWN_PRICE.out} per 1M tokens`);
      }
      p = UNKNOWN_PRICE;
    }
    const usd = (usage.in * p.in + usage.out * p.out) / 1e6;
    this.total += usd;
    if (this.total > this.capUsd) throw new BudgetExceeded(this.total, this.capUsd);
    return usd;
  }

  spent(): number {
    return this.total;
  }
}
