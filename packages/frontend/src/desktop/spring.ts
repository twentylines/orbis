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

/** Follows news that comes in steps, and never moves in steps itself: it spreads each one over the time until the next. */
export class Glide {
  value: number;
  velocity = 0;
  private goal: number;
  private rate = 0;
  private every = 1;
  private waited = 0;
  private news: number;

  constructor(
    initial: number,
    private readonly most: number,
  ) {
    this.value = initial;
    this.goal = initial;
    this.news = initial;
  }

  step(news: number, seconds: number, hurry = false) {
    this.waited += seconds;
    if (news !== this.news) {
      this.every += (Math.max(0.4, Math.min(6, this.waited)) - this.every) * 0.6;
      this.rate = Math.min(this.most, Math.abs(news - this.goal) / this.every);
      this.waited = 0;
      this.news = news;
    }
    const pull = hurry ? 2.6 : 1.7;
    const steps = Math.max(1, Math.ceil(seconds / 0.004));
    const slice = seconds / steps;
    for (let index = 0; index < steps; index++) {
      const far = news - this.goal;
      this.goal += Math.sign(far) * Math.min(Math.abs(far), (hurry ? this.most : this.rate) * slice);
      this.velocity += (pull * pull * (this.goal - this.value) - 2 * pull * this.velocity) * slice;
      this.value += this.velocity * slice;
    }
    if (Math.abs(news - this.value) < 0.0002 && Math.abs(this.velocity) < 0.0002) this.snap(news);
    return this.value !== news;
  }

  snap(value: number) {
    this.value = value;
    this.goal = value;
    this.news = value;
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
