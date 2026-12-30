import { expect, it } from 'vitest';
import { goOnTo } from './go-on-to';

const made = (html: string) => {
  const element = document.createElement('main');
  element.innerHTML = html;
  return element;
};
const pages = [
  '<p class="a">One</p><ul><li>1</li><li>2</li><li>3</li></ul><img src="x">',
  '<p class="b" title="t">Two</p><ul><li>1</li><li>3</li></ul><img src="x">',
  '<p class="a">One</p><ul><li>0</li><li>1</li><li>2</li><li>3</li></ul><section>more</section><img src="x">',
  '<ul></ul>',
  'only text',
];

it('ends as every other page, whatever the two have in common', () => {
  for (const from of pages)
    for (const to of pages) {
      const copy = made(from);
      goOnTo(copy, made(from), made(to));
      expect(copy.innerHTML).toBe(to);
    }
});

it('keeps the parts that stay and what was written into them', () => {
  const copy = made(pages[0] as string);
  const image = copy.querySelector('img') as HTMLImageElement;
  const last = copy.querySelectorAll('li')[2];
  image.setAttribute('src', 'kept');
  goOnTo(copy, made(pages[0] as string), made(pages[1] as string));
  expect(copy.querySelector('img')).toBe(image);
  expect(image.getAttribute('src')).toBe('kept');
  expect(copy.querySelectorAll('li')[1]).toBe(last);
});
