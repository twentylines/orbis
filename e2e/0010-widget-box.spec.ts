import { expect, test } from '@playwright/test';
import { checkFolder } from '../packages/common/src/schemas/theme/check';

const manifest = { api: 1, id: 'grabby', name: 'Grabby', version: '1.0.0', sizes: ['small'] };
const css = `.out { position: absolute; top: -400px; left: -900px; width: 3000px; height: 3000px; z-index: 10;
  background: #ff0000; box-shadow: 0 0 0 900px #ff0000; }`;

// The checker lets a widget place things absolutely. Only the box Orbis draws around it keeps them inside.
test('a widget neither paints nor catches clicks outside its box', async ({ page }) => {
  const files = { 'widget.json': JSON.stringify(manifest), 'template.html': '<div class="out">x</div>', 'widget.css': css };
  const checked = checkFolder(new Map(Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)])));
  expect(checked.messages).toEqual([]);
  await page.setViewportSize({ width: 360, height: 360 });
  await page.setContent(`<body style="margin:0;background:#fff"><div class="widget-card" style="position:absolute;left:100px;top:100px;width:160px">
    <div class="widget-view" data-widget="grabby" style="height:60px"><div data-own="out">x</div></div></div></body>`);
  await page.addStyleTag({ path: 'packages/frontend/src/modules/widgets/widget-view.css' });
  await page.addStyleTag({ content: checked.css });

  const reach = async () => {
    const picture = (await page.screenshot()).toString('base64');
    return page.evaluate(async (data) => {
      const view = document.querySelector('.widget-view');
      if (!view) throw new Error('The widget is missing.');
      const box = view.getBoundingClientRect();
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
      const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
      if (!context) throw new Error('The picture cannot be read.');
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      const scale = image.width / innerWidth;
      const found = { inside: 0, painted: 0, caught: 0 };
      for (let y = 2; y < innerHeight; y += 4) {
        for (let x = 2; x < innerWidth; x += 4) {
          const at = (Math.floor(y * scale) * image.width + Math.floor(x * scale)) * 4;
          const red = (pixels[at] ?? 0) > 200 && (pixels[at + 1] ?? 255) < 60;
          const within = x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
          if (within) found.inside += Number(red);
          else {
            found.painted += Number(red);
            found.caught += Number(view.contains(document.elementFromPoint(x, y)));
          }
        }
      }
      return found;
    }, picture);
  };
  const kept = await reach();
  expect(kept).toMatchObject({ painted: 0, caught: 0 });
  expect(kept.inside).toBeGreaterThan(100);

  await page.addStyleTag({ content: '.widget-view { contain: none !important; overflow: visible !important }' });
  const loose = await reach();
  expect(loose.painted).toBeGreaterThan(1000);
  expect(loose.caught).toBeGreaterThan(1000);
});
