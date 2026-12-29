// One waiter per pool. Keep a pending bit even during a claim and while all
// slots are full: a commit may arrive after the query took its snapshot.
export class WorkerWake {
  private pending = false;
  private finish: (() => void) | undefined;
  private linkedUntil = 0;

  private counts = { hints: 0, empty: 0, claimed: 0 };

  receiveJob() {
    this.counts.hints++;
    this.notify();
  }

  recordClaim(found: boolean) {
    if (found) this.counts.claimed++;
    else this.counts.empty++;
  }

  takeCounts() {
    const result = this.counts;
    this.counts = { hints: 0, empty: 0, claimed: 0 };
    return result;
  }

  confirmLink(now = Date.now()) {
    this.linkedUntil = now + 90_000;
  }

  connected(now = Date.now()) {
    return now < this.linkedUntil;
  }

  notify() {
    if (this.finish) this.finish();
    else this.pending = true;
  }

  async wait(ms: number) {
    if (this.pending) {
      this.pending = false;
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.finish = undefined;
        resolve();
      }, ms);
      this.finish = () => {
        clearTimeout(timer);
        this.finish = undefined;
        resolve();
      };
    });
  }
}
