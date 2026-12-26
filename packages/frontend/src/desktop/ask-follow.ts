const holding = 140;

/** Keeps the end of a conversation in sight, but only while nobody moves it with their own hands. */
export class Follow {
  on = true;
  /** Somebody chose the place, so a card that waits no longer decides it. */
  isMoved = false;
  top = 0;
  private until = 0;
  private aims: HTMLButtonElement | null = null;

  /** Orbis itself scrolled to here. */
  put(top: number) {
    this.top = top;
  }

  /** For a plain scroller: shows its end, unless somebody went up in it. */
  toEnd(room: HTMLElement) {
    if (!this.on) return;
    room.scrollTop = room.scrollHeight;
    this.put(room.scrollTop);
  }

  moved({ scrollTop, scrollHeight, clientHeight }: HTMLElement) {
    this.scrolled(scrollTop, scrollHeight - scrollTop - clientHeight, performance.now());
  }

  /** Somebody scrolls. The momentum of a trackpad says so as long as it runs. */
  touch(now: number) {
    this.until = Math.max(this.until, now + holding);
  }

  /** A button must not leave the pointer that is about to press it. */
  aim(button: HTMLButtonElement | null) {
    this.aims = button;
  }

  /** There is less to see than a moment ago, so the browser moves the end by itself. It glides there instead. */
  isCut(last: number) {
    if (this.until === 0 || last >= this.top - 0.5) return false;
    this.until = 0;
    return true;
  }

  isHeld(now: number) {
    return now < this.until || (this.aims?.isConnected === true && !this.aims.disabled);
  }

  /** The place changed. `rest` is what is left below. Says whether somebody else than Orbis did that. */
  scrolled(top: number, rest: number, now: number) {
    const moved = top - this.top;
    if (Math.abs(moved) < 0.5) return false;
    // The browser itself moves the end up when there is less below. `isCut` still needs to know where it was.
    if (this.on && moved < 0 && rest < 1) return false;
    this.top = top;
    this.touch(now);
    this.isMoved = true;
    if (moved > 0 && rest < 4) this.on = true;
    else if (moved < 0 && rest >= 4) this.on = false;
    return true;
  }
}
