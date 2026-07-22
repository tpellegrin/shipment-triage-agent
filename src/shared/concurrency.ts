import pLimit from "p-limit";

export class ConcurrencyLimit {
  private limitFn: ReturnType<typeof pLimit>;

  constructor(limit: number) {
    this.limitFn = pLimit(limit);
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    return this.limitFn(fn);
  }
}
