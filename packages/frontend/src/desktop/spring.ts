export class Spring {
  value: number;
  target: number;
  velocity = 0;

  constructor(
    initial: number,
    public stiffness: number,
    public damping: number,
  ) {
    this.value = initial;
    this.target = initial;
  }

  step(seconds: number, reduced = false) {
    if (reduced) {
      this.snap();
      return false;
    }
    const steps = Math.max(1, Math.ceil(seconds / 0.004));
    const slice = seconds / steps;
    for (let index = 0; index < steps; index++) {
      this.velocity += (this.stiffness * (this.target - this.value) - this.damping * this.velocity) * slice;
      this.value += this.velocity * slice;
    }
    if (Math.abs(this.target - this.value) < 0.004 && Math.abs(this.velocity) < 0.02) {
      this.snap();
      return false;
    }
    return true;
  }

  snap(target = this.target) {
    this.target = target;
    this.value = target;
    this.velocity = 0;
  }
}

// Frame timestamps can precede performance.now(), and a hidden tab can resume
// after minutes. Bound both so a spring never integrates a negative or huge step.
export const frameSeconds = (now: number, last: number) => Math.max(0.001, Math.min(0.034, (now - last) / 1000));

export const clamp = (value: number, low = 0, high = 1) => Math.max(low, Math.min(high, value));
export const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;
// A finger can pull forever; whatever it holds gives less the further it goes.
export const rubber = (distance: number, limit: number) => {
  const pulled = Math.abs(distance) * 0.45;
  return (Math.sign(distance) * limit * pulled) / (limit + pulled);
};
export const smooth = (low: number, high: number, value: number) => {
  const amount = clamp((value - low) / (high - low));
  return amount * amount * (3 - 2 * amount);
};
