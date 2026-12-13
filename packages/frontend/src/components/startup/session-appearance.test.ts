import { expect, test } from 'bun:test';
import { transitionSessionAppearance } from './session-appearance';

function fixture(same = false) {
  const motions: {
    subject: string;
    frames: Keyframe[];
    duration: number | undefined;
    animation: Animation;
    finish: () => void;
  }[] = [];
  const makeElement = (subject: string, background = 'rgba(0, 0, 0, 0)') => {
    const props = new Map<string, string>();
    return {
      props,
      style: { setProperty: (name: string, value: string) => props.set(name, value), background: '', backgroundColor: '', opacity: '' },
      computed: {
        objectFit: 'cover',
        objectPosition: '50% 50%',
        filter: 'none',
        transform: 'none',
        transformOrigin: '0px 0px',
        backgroundColor: background,
        backgroundImage: 'none',
        background,
        getPropertyValue: (key: string) => props.get(key) ?? '',
      },
      dataset: {} as Record<string, string>,
      animate: (frames: Keyframe[], timing: KeyframeAnimationOptions) => {
        let finish = () => {};
        let cancel = () => {};
        const finished = new Promise<void>((resolve, reject) => {
          finish = resolve;
          cancel = () => reject(new Error('cancelled'));
        });
        const animation = { finished, cancel, startTime: null } as unknown as Animation;
        motions.push({ subject, frames, duration: Number(timing.duration), animation, finish });
        return animation;
      },
    };
  };
  const surface = Object.assign(makeElement('surface'), { ownerDocument: { timeline: { currentTime: 85 } } });
  const shell = Object.assign(makeElement('orb', '#112233'), { closest: () => surface });
  const desktop = makeElement('desktop');
  const shade = makeElement('shade', 'rgba(0, 0, 0, 0.2)');
  const targetShade = makeElement('target shade', same ? shade.computed.backgroundColor : 'rgba(0, 0, 0, 0.4)');
  const old = Object.assign(makeElement('old'), { complete: true, naturalWidth: 12, currentSrc: '/old.webp', src: '/old.webp' });
  old.style.opacity = '1';
  const clone = Object.assign(makeElement('new'), {
    decode: undefined as (() => Promise<void>) | undefined,
    removed: false,
    remove() {
      this.removed = true;
    },
  });
  const targetUrl = same ? old.src : '/new.webp';
  let copies = 0;
  const target = Object.assign(makeElement('target'), {
    complete: true,
    naturalWidth: 12,
    currentSrc: targetUrl,
    src: targetUrl,
    cloneNode: () => {
      copies++;
      return clone;
    },
  });
  const queryLayer = (selector: string, image: typeof old, shade: ReturnType<typeof makeElement>) =>
    selector.startsWith('img') ? image : selector === '.desktop-wallpaper-shade' ? shade : null;
  const sourceLayer = { querySelector: (selector: string) => queryLayer(selector, old, shade), insertBefore: () => undefined };
  const targetLayer = { querySelector: (selector: string) => queryLayer(selector, target, targetShade) };
  const oldGetComputedStyle = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle');
  const oldCSS = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: (element: typeof surface) => element.computed });
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { registerProperty() {} } });
  surface.props.set('--desktop-surface', '#112233');
  surface.props.set('--desktop-accent', '#ffffff');
  surface.props.set('--orbis-auth-opacity', '0.72');
  desktop.props.set('--desktop-surface', same ? '#112233' : '#aabbcc');
  desktop.props.set('--desktop-accent', same ? '#ffffff' : '#000000');
  desktop.dataset.desktopPreset = same ? 'stone' : 'ocean';
  surface.dataset.desktopPreset = 'stone';
  const restore = () => {
    for (const [name, descriptor] of [
      ['CSS', oldCSS],
      ['getComputedStyle', oldGetComputedStyle],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
  return {
    surface,
    shell,
    clone,
    old,
    shade,
    motions,
    copies: () => copies,
    restore,
    run: (reduced = false, signal?: AbortSignal) =>
      transitionSessionAppearance(
        shell as unknown as HTMLElement,
        Object.assign(desktop, { querySelector: () => targetLayer }) as unknown as HTMLElement,
        reduced,
        signal,
      ),
    attach: () => Object.assign(surface, { querySelector: () => sourceLayer }),
  };
}

test('wallpaper, shade, orb glass color and palette animate together and remain painted after settle', async () => {
  const f = fixture();
  f.attach();
  const abort = new AbortController();
  try {
    const settling = f.run(false, abort.signal);
    expect(f.motions.map(({ subject }) => subject)).toEqual(['surface', 'orb', 'new', 'shade']);
    expect(f.motions.every(({ animation, duration }) => animation.startTime === 85 && duration === 420)).toBe(true);
    expect(f.motions[0]?.frames[1]).toEqual({ '--desktop-surface': '#aabbcc', '--desktop-accent': '#000000' });
    expect(f.shell.style.opacity).toBe('');
    expect(f.surface.style.opacity).toBe('');
    expect(f.old.style.opacity).toBe('1');
    expect(f.clone.style.opacity).toBe('0');
    for (const motion of f.motions) motion.finish();
    await settling;
    abort.abort();
    expect(f.clone.removed).toBe(false);
    expect(f.clone.style.opacity).toBe('1');
    expect(f.clone.dataset.wallpaperDisplayed).toBe('true');
    expect(f.old.style.opacity).toBe('0');
    expect(f.surface.props.get('--desktop-accent')).toBe('#000000');
    expect(f.surface.dataset.desktopPreset).toBe('ocean');
    expect(f.shell.style.backgroundColor).toBe('rgb(from #aabbcc r g b / 0.72)');
    expect(f.shade.style.background).toBe('rgba(0, 0, 0, 0.4)');
  } finally {
    f.restore();
  }
});

test('identical scenes do not animate or copy the wallpaper', async () => {
  const f = fixture(true);
  f.attach();
  try {
    await f.run();
    expect(f.motions).toHaveLength(0);
    expect(f.copies()).toBe(0);
    expect(f.old.style.opacity).toBe('1');
  } finally {
    f.restore();
  }
});

test('reduced motion commits the decoded scene without animation', async () => {
  const f = fixture();
  f.attach();
  try {
    await f.run(true);
    expect(f.motions).toHaveLength(0);
    expect(f.clone.style.opacity).toBe('1');
    expect(f.surface.dataset.desktopPreset).toBe('ocean');
  } finally {
    f.restore();
  }
});

test('aborting during decode or during the change leaves the captured scene untouched', async () => {
  for (const decoding of [true, false]) {
    const f = fixture();
    f.attach();
    const abort = new AbortController();
    try {
      if (decoding) f.clone.decode = () => new Promise<void>(() => {});
      const settling = f.run(false, abort.signal);
      abort.abort();
      await settling;
      expect(f.clone.removed).toBe(true);
      expect(f.surface.dataset.desktopPreset).toBe('stone');
      expect(f.surface.props.get('--desktop-accent')).toBe('#ffffff');
      expect(f.old.style.opacity).toBe('1');
    } finally {
      f.restore();
    }
  }
});
