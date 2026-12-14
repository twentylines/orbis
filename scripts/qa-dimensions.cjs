const { dom } = require('./host-devices-checks.cjs');

function textScale(key) {
  async function restoreText(page) {
    await page.evaluate((key) => {
      const state = window[key];
      if (!state) return;
      state.observer.disconnect();
      for (const [element, value] of state.entries)
        for (const [name, original, priority] of value.original) {
          if (original) element.style.setProperty(name, original, priority);
          else element.style.removeProperty(name);
        }
      delete window[key];
    }, key);
  }

  async function scaleText(page, factor) {
    await restoreText(page);
    if (factor === 1) return;
    await page.evaluate(
      ({ factor, key }) => {
        const entries = new Map();
        const suitable = (element) => element instanceof HTMLElement && !element.matches('script,style,link,meta');
        const remember = (elements) => {
          const values = elements.map((element) => {
            const style = getComputedStyle(element);
            return [
              element,
              {
                font: Number.parseFloat(style.fontSize),
                line: style.lineHeight,
                original: ['font-size', 'line-height'].map((name) => [
                  name,
                  element.style.getPropertyValue(name),
                  element.style.getPropertyPriority(name),
                ]),
              },
            ];
          });
          for (const [element, value] of values) entries.set(element, value);
        };
        const apply = () => {
          for (const [element, value] of entries)
            if (element.isConnected) {
              if (Number.isFinite(value.font)) element.style.setProperty('font-size', `${value.font * factor}px`, 'important');
              if (value.line !== 'normal') element.style.setProperty('line-height', `${Number.parseFloat(value.line) * factor}px`, 'important');
            }
        };
        remember([...document.querySelectorAll('body,body *')].filter(suitable));
        apply();
        const observer = new MutationObserver((records) => {
          const added = new Set();
          for (const record of records)
            for (const node of record.addedNodes) {
              if (!(node instanceof HTMLElement)) continue;
              if (suitable(node) && node.isConnected && !entries.has(node)) added.add(node);
              for (const child of node.querySelectorAll('*')) if (suitable(child) && child.isConnected && !entries.has(child)) added.add(child);
            }
          if (!added.size) return;
          observer.disconnect();
          try {
            const pending = [...added];
            const roots = pending.filter((element) => {
              for (let parent = element.parentElement; parent; parent = parent.parentElement) if (added.has(parent)) return false;
              return true;
            });
            for (const root of roots) {
              const wrapper = document.createElement('div');
              wrapper.style.cssText = `position:fixed;left:-100000px;top:0;width:${innerWidth}px;visibility:hidden;pointer-events:none;contain:layout style paint;`;
              const chain = [];
              for (let ancestor = root.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement)
                chain.unshift(ancestor);
              let destination = wrapper;
              const restoreClone = (source, target) => {
                const value = entries.get(source);
                if (value)
                  for (const [name, original, priority] of value.original) {
                    if (original) target.style.setProperty(name, original, priority);
                    else target.style.removeProperty(name);
                  }
              };
              for (const ancestor of chain) {
                const copy = ancestor.cloneNode(false);
                restoreClone(ancestor, copy);
                destination.append(copy);
                destination = copy;
              }
              const subtree = root.cloneNode(true);
              const originalElements = [root, ...root.querySelectorAll('*')];
              const copyElements = [subtree, ...subtree.querySelectorAll('*')];
              for (const [index, source] of originalElements.entries()) if (source instanceof HTMLElement) restoreClone(source, copyElements[index]);
              destination.append(subtree);
              document.body.append(wrapper);
              try {
                for (const [index, element] of originalElements.entries())
                  if (added.has(element)) {
                    const style = getComputedStyle(copyElements[index]);
                    entries.set(element, {
                      font: Number.parseFloat(style.fontSize),
                      line: style.lineHeight,
                      original: ['font-size', 'line-height'].map((name) => [
                        name,
                        element.style.getPropertyValue(name),
                        element.style.getPropertyPriority(name),
                      ]),
                    });
                  }
              } finally {
                wrapper.remove();
              }
            }
            for (const element of added) {
              const value = entries.get(element);
              if (Number.isFinite(value.font)) element.style.setProperty('font-size', `${value.font * factor}px`, 'important');
              if (value.line !== 'normal') element.style.setProperty('line-height', `${Number.parseFloat(value.line) * factor}px`, 'important');
            }
          } finally {
            observer.observe(document.body, { childList: true, subtree: true });
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        window[key] = { factor, entries, observer };
      },
      { factor, key },
    );
    await dom.settle(page);
  }

  return { scaleText, restoreText };
}
module.exports = { textScale, ...textScale('__orbisHostHistoryTextScale') };
