import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Budget, DEFAULT_PRICES, type Price, type Usage } from '@ferrata/agent';

export interface BudgetFile {
  capUsd: number;
  spentUsd: number;
  byModel: Record<string, number>;
  updatedAt: string;
}

export function readBudgetFile(file: string, capUsd = 0): BudgetFile {
  if (!existsSync(file)) return { capUsd, spentUsd: 0, byModel: {}, updatedAt: new Date(0).toISOString() };
  const j = JSON.parse(readFileSync(file, 'utf8')) as Partial<BudgetFile>;
  return { capUsd: j.capUsd ?? capUsd, spentUsd: j.spentUsd ?? 0, byModel: j.byModel ?? {}, updatedAt: j.updatedAt ?? '' };
}

function writeBudgetFile(file: string, b: BudgetFile): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(b, null, 1) + '\n');
  renameSync(tmp, file);
}

/**
 * A Budget whose spend is shared by every run through one file: a new process starts with the cap minus what
 * earlier runs spent, and every charge is written through at once (also the one that passes the cap).
 * One writer at a time: runs that share the file run one after another.
 */
export class SharedBudget extends Budget {
  private flushed = 0;

  constructor(
    readonly file: string,
    readonly totalCapUsd: number,
    prices: Record<string, Price> = DEFAULT_PRICES,
  ) {
    super(Math.max(0, totalCapUsd - readBudgetFile(file).spentUsd), prices);
  }

  override charge(model: string, usage: Usage): number {
    try {
      return super.charge(model, usage);
    } finally {
      this.flush(model);
    }
  }

  private flush(model: string): void {
    const delta = this.spent() - this.flushed;
    if (delta <= 0) return;
    const cur = readBudgetFile(this.file, this.totalCapUsd);
    cur.capUsd = this.totalCapUsd;
    cur.spentUsd += delta;
    cur.byModel[model] = (cur.byModel[model] ?? 0) + delta;
    cur.updatedAt = new Date().toISOString();
    writeBudgetFile(this.file, cur);
    this.flushed += delta;
  }

  /** Spend across every run so far, this one included. */
  totalSpent(): number {
    return readBudgetFile(this.file).spentUsd;
  }
}

export function openBudget(file: string, capUsd: number, prices?: Record<string, Price>): SharedBudget {
  return new SharedBudget(file, capUsd, prices);
}
