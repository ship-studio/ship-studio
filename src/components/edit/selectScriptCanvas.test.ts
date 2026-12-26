import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import scriptHtml from '../../../src-tauri/src/proxy/select_script.html?raw';

const scriptJs = scriptHtml.replace(/^<script>/, '').replace(/<\/script>\s*$/, '');

beforeAll(() => {
  vi.useFakeTimers();
  window.eval(scriptJs);
});

afterAll(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it('pins the root height for a canvas without touching the site around it', async () => {
  document.body.innerHTML = '<main><div id="scroller">Nested content</div></main>';
  const siteStyle = document.createElement('style');
  siteStyle.textContent = `
    html { scrollbar-width: auto; scrollbar-gutter: stable; }
    #scroller { height: 100px; overflow: auto; scrollbar-width: thin; }
  `;
  document.head.appendChild(siteStyle);
  const originalSiteCss = siteStyle.sheet!.cssRules[0].cssText;
  // Everything the canvas adds is off until it is told it is on a canvas, so
  // the ordinary single-frame preview costs exactly what it did before.
  expect(document.getElementById('ss-root-height')).toBeNull();

  const announce = () => {
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'ss:canvas', on: true, vh: 700 } })
    );
  };
  announce();

  const pin = document.querySelector<HTMLStyleElement>('#ss-root-height')!;
  const rules = Array.from(pin.sheet!.cssRules) as CSSStyleRule[];
  const root = rules.find((rule) => rule.selectorText === 'html')!.style;
  // The device height, not the frame's: that is what makes a page laid out in
  // a 13,000px frame still believe `100vh` is one screen.
  expect(root.getPropertyValue('height')).toBe('700px');
  expect(root.getPropertyPriority('height')).toBe('important');
  // Overflow must remain visible: clipping the root to its device height would
  // remove the page below the first screen, even with a full-height iframe.
  expect(root.getPropertyValue('overflow')).toBe('visible');
  // The site's own stylesheet is read, never rewritten, and nested scrollers
  // keep their own scrolling and their own scrollbars.
  expect(siteStyle.sheet!.cssRules[0].cssText).toBe(originalSiteCss);
  expect(getComputedStyle(document.getElementById('scroller')!).overflow).toBe('auto');
  expect(getComputedStyle(document.getElementById('scroller')!).scrollbarWidth).toBe('thin');

  // Re-announcing and settling must not turn the head observer into a loop.
  const mutations: MutationRecord[] = [];
  const observer = new MutationObserver((records) => mutations.push(...records));
  observer.observe(pin, { childList: true, subtree: true, characterData: true });
  announce();
  await vi.advanceTimersByTimeAsync(1200);
  observer.disconnect();
  expect(mutations).toEqual([]);
});

it('remeasures late content after settling and shrinks again without idle polling', async () => {
  document.body.innerHTML = '<main></main>';
  window.dispatchEvent(
    new MessageEvent('message', { data: { type: 'ss:canvas', on: true, vh: 700 } })
  );
  document.body.style.margin = '0';
  const main = document.querySelector('main')!;
  vi.spyOn(main, 'getBoundingClientRect').mockReturnValue({ bottom: 900 } as DOMRect);
  await vi.advanceTimersByTimeAsync(11000);
  const post = vi.spyOn(window.parent, 'postMessage');
  const extra = document.createElement('section');
  vi.spyOn(extra, 'getBoundingClientRect').mockReturnValue({ bottom: 2800 } as DOMRect);
  document.body.appendChild(extra);
  await vi.advanceTimersByTimeAsync(800);
  expect(post).toHaveBeenCalledWith({ type: 'ss:pageHeight', height: 2800 }, '*');
  extra.remove();
  await vi.advanceTimersByTimeAsync(800);
  expect(post).toHaveBeenCalledWith({ type: 'ss:pageHeight', height: 900 }, '*');
  const count = post.mock.calls.filter(
    ([d]) => (d as { type?: string }).type === 'ss:pageHeight'
  ).length;
  await vi.advanceTimersByTimeAsync(12000);
  expect(
    post.mock.calls.filter(([d]) => (d as { type?: string }).type === 'ss:pageHeight')
  ).toHaveLength(count);
  post.mockRestore();
});

/** Every box the select layer draws: the hover box plus one per selected
 *  element. They are the only `[data-ss-overlay]` divs on the page. */
const overlayBoxes = () =>
  Array.from(document.querySelectorAll<HTMLElement>('div[data-ss-overlay]'));

it('keeps the selection outline 1.5 screen pixels at every canvas zoom', () => {
  // The fixture itself has to be real: `?raw` has silently yielded an empty
  // string before, and every assertion below would then pass on nothing.
  expect(scriptJs).toContain('ss:canvasScale');

  document.body.innerHTML = '<section class="hero"><p class="copy">Hi</p></section>';
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:activate' } }));
  document.querySelector('.copy')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

  const boxes = overlayBoxes();
  // A guard, not decoration: with no box to measure, every width assertion
  // below would iterate an empty set and pass.
  expect(boxes.length).toBeGreaterThan(0);

  // What must hold is the RENDERED width — the page sits inside the canvas's
  // scale transform, so the border the user sees is `borderWidth x scale`.
  const renderedWidths = (scale: number) => {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:canvasScale', scale } }));
    return overlayBoxes().map((box) => Number.parseFloat(box.style.borderWidth) * scale);
  };

  expect(renderedWidths(0.25)).toEqual(boxes.map(() => 1.5));
  expect(renderedWidths(3)).toEqual(boxes.map(() => 1.5));

  // A box created AFTER the scale arrived is born at the right width too.
  document.querySelector('.hero')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  expect(overlayBoxes().map((box) => Number.parseFloat(box.style.borderWidth) * 3)).toEqual(
    overlayBoxes().map(() => 1.5)
  );

  // Off the canvas there is no transform to cancel, so it is a plain 1.5px.
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:canvas', on: false } }));
  expect(overlayBoxes().map((box) => box.style.borderWidth)).toEqual(
    overlayBoxes().map(() => '1.5px')
  );
});

it('drops the selection and its boxes when the host says the canvas was clicked', () => {
  document.body.innerHTML = '<section class="hero"><p class="copy">Hi</p></section>';
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:activate' } }));
  const copy = document.querySelector('.copy')!;
  copy.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  expect(overlayBoxes().filter((box) => box.style.display === 'block').length).toBeGreaterThan(0);
  // The selection is live: a mutation aimed at it lands. Without this the
  // "no longer lands" assertion below would pass on a selection that never
  // worked in the first place.
  window.dispatchEvent(
    new MessageEvent('message', { data: { type: 'ss:mutate', className: 'copy selected' } })
  );
  expect(copy.getAttribute('class')).toBe('copy selected');

  const post = vi.spyOn(window.parent, 'postMessage');
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:deselect' } }));

  // The boxes are the thing on screen, and the selection behind them is what
  // an edit would land on: both have to go.
  expect(overlayBoxes().filter((box) => box.style.display === 'block')).toEqual([]);
  window.dispatchEvent(
    new MessageEvent('message', { data: { type: 'ss:mutate', className: 'copy after' } })
  );
  expect(copy.getAttribute('class')).toBe('copy selected');
  // And the host is told, so its panels, toolbar and tree let go at the same
  // moment rather than describing an element nothing points at.
  expect(post).toHaveBeenCalledWith({ type: 'ss:deselect' }, '*');
  post.mockRestore();
});

it('leaves React-owned elements in place and previews a canvas move with a green line', () => {
  document.body.innerHTML =
    '<main class="page"><section class="source">Source</section><section class="target">Target</section></main>';
  const source = document.querySelector<HTMLElement>('.source')!;
  const target = document.querySelector<HTMLElement>('.target')!;
  vi.spyOn(source, 'getBoundingClientRect').mockReturnValue({
    top: 0,
    left: 0,
    bottom: 20,
    right: 200,
    width: 200,
    height: 20,
  } as DOMRect);
  vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
    top: 40,
    left: 0,
    bottom: 60,
    right: 200,
    width: 200,
    height: 20,
  } as DOMRect);
  const originalElementFromPoint = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: vi.fn(() => target),
  });
  const post = vi.spyOn(window.parent, 'postMessage');

  try {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:activate' } }));
    source.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    source.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 10, clientY: 10 })
    );
    document.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, button: 0, clientX: 20, clientY: 59 })
    );

    // React owns these nodes: moving one before its source update makes React
    // reconcile against a DOM tree it no longer recognises (`removeChild`).
    expect(Array.from(document.querySelector('main')!.children)).toEqual([source, target]);
    expect(source.getAttribute('style')).toBeNull();
    const indicator = Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).find(
      (element) => element.style.display === 'block' && element.style.height === '2px'
    );
    expect(indicator?.style.background).toBe('rgba(70, 231, 111, 0.98)');
    // No synthetic tag-name box follows the cursor; the real element remains rendered.
    expect(
      Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).every(
        (element) => element.textContent === ''
      )
    ).toBe(true);

    document.dispatchEvent(
      new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 20, clientY: 59 })
    );
    const move = post.mock.calls
      .map(([data]) => data as Record<string, unknown>)
      .find((data) => data.type === 'ss:canvasMove')!;
    expect(move).toMatchObject({
      position: 'after',
      source: { signature: { className: 'source' } },
      target: { signature: { className: 'target' } },
    });
    expect(Array.from(document.querySelector('main')!.children)).toEqual([source, target]);

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'ss:canvasMoveResult', moveId: move.moveId, ok: false },
      })
    );
    expect(Array.from(document.querySelector('main')!.children)).toEqual([source, target]);
  } finally {
    post.mockRestore();
    if (originalElementFromPoint) {
      Object.defineProperty(document, 'elementFromPoint', originalElementFromPoint);
    } else {
      Reflect.deleteProperty(document, 'elementFromPoint');
    }
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:deactivate' } }));
  }
});

it('routes host pointer placement to the exact classless canvas target', () => {
  document.body.innerHTML = '<main><div id="target">Classless target</div></main>';
  const target = document.getElementById('target')!;
  vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
    top: 0,
    left: 0,
    bottom: 100,
    right: 100,
    width: 100,
    height: 100,
  } as DOMRect);

  let hit: Element = target;
  const originalElementFromPoint = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: vi.fn(() => hit),
  });
  const post = vi.spyOn(window.parent, 'postMessage');
  const sendPointer = (
    gestureId: string,
    kind: string,
    phase: 'move' | 'drop' | 'leave',
    y: number
  ) => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'ss:canvasInsertPointer', gestureId, kind, phase, x: 50, y },
      })
    );
  };

  try {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:deactivate' } }));
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:activate' } }));

    const placements = [
      { name: 'before', y: 10 },
      { name: 'inside', y: 50 },
      { name: 'after', y: 90 },
    ] as const;
    for (const { name, y } of placements) {
      const gestureId = `gesture-${name}`;
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'ss:canvasInsertStart', gestureId, kind: 'p' },
        })
      );

      sendPointer(gestureId, 'p', 'move', y);
      const candidate = post.mock.calls
        .map(([data]) => data as Record<string, unknown>)
        .find((data) => data.type === 'ss:canvasInsertCandidate' && data.gestureId === gestureId);
      expect(candidate).toMatchObject({
        kind: 'p',
        position: name,
        signature: { tagName: 'div', className: '' },
      });
      expect(
        Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).some(
          (line) => line.style.display === 'block' && line.style.height === '2px'
        )
      ).toBe(false);
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'ss:canvasInsertValidation',
            gestureId,
            requestId: candidate?.requestId,
            reason: null,
          },
        })
      );
      expect(
        Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).some(
          (line) => line.style.display === 'block' && line.style.height === '2px'
        )
      ).toBe(true);

      sendPointer(gestureId, 'p', 'drop', y);

      const insert = post.mock.calls
        .map(([data]) => data as Record<string, unknown>)
        .find((data) => data.type === 'ss:canvasInsert' && data.gestureId === gestureId);
      expect(insert).toMatchObject({
        position: name,
        kind: 'p',
        signature: { tagName: 'div', className: '' },
      });
      const dropId = insert?.dropId;
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'ss:canvasInsertResult', gestureId, dropId, ok: false },
        })
      );
    }

    // The injected editor excludes body from normal selection, but the Add
    // drop path must still resolve a real body target when the canvas is blank.
    hit = document.documentElement;
    const gestureId = 'gesture-shell';
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'ss:canvasInsertStart', gestureId, kind: 'section' },
      })
    );
    sendPointer(gestureId, 'section', 'move', 50);
    sendPointer(gestureId, 'section', 'drop', 50);
    const shellCandidate = post.mock.calls
      .map(([data]) => data as Record<string, unknown>)
      .find((data) => data.type === 'ss:canvasInsertCandidate' && data.gestureId === gestureId);
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'ss:canvasInsertEnd', gestureId, kind: 'section' },
      })
    );
    sendPointer(gestureId, 'section', 'leave', 50);
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'ss:canvasInsertValidation',
          gestureId,
          requestId: shellCandidate?.requestId,
          reason: null,
        },
      })
    );
    const shellInsert = post.mock.calls
      .map(([data]) => data as Record<string, unknown>)
      .find((data) => data.type === 'ss:canvasInsert' && data.gestureId === gestureId);
    expect(shellInsert).toMatchObject({
      position: 'inside',
      signature: { tagName: 'body', className: '' },
    });
  } finally {
    post.mockRestore();
    if (originalElementFromPoint) {
      Object.defineProperty(document, 'elementFromPoint', originalElementFromPoint);
    } else {
      Reflect.deleteProperty(document, 'elementFromPoint');
    }
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:deactivate' } }));
  }
});

it('mirrors validated tree destinations with the matching insertion cue', () => {
  document.body.innerHTML = '<main><section class="target">Target</section></main>';
  const target = document.querySelector<HTMLElement>('.target')!;
  vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
    top: 20,
    left: 10,
    bottom: 80,
    right: 210,
    width: 200,
    height: 60,
  } as DOMRect);
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:activate' } }));
  const post = vi.spyOn(window.parent, 'postMessage');
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'ss:requestTree' } }));
  const treeMessage = post.mock.calls
    .map(
      ([data]) =>
        data as {
          type?: string;
          tree?: { i: number; k?: Array<{ i: number; k?: Array<{ i: number }> }> };
        }
    )
    .find((data) => data.type === 'ss:tree');
  const nodeId = treeMessage?.tree?.k?.[0]?.k?.[0]?.i;
  expect(nodeId).toBeDefined();
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'ss:treeInsertPreview', gestureId: 'tree-1', nodeId, position: 'inside' },
    })
  );
  const outline = Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).find(
    (box) => box.style.display === 'block' && box.style.width === '200px'
  );
  expect(outline?.style.borderColor).toBe('rgba(70, 231, 111, 0.98)');
  expect(
    Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).some(
      (box) => box.style.display === 'block' && box.style.height === '2px'
    )
  ).toBe(false);
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'ss:treeInsertPreview', gestureId: 'tree-1', nodeId: null },
    })
  );
  expect(
    Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).filter(
      (box) => box.style.display === 'block' && box.style.borderColor === 'rgba(70, 231, 111, 0.98)'
    )
  ).toHaveLength(0);
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'ss:treeInsertPreview', gestureId: 'tree-2', nodeId, position: 'after' },
    })
  );
  expect(
    Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).some(
      (line) => line.style.display === 'block' && line.style.height === '2px'
    )
  ).toBe(true);
  expect(
    Array.from(document.querySelectorAll<HTMLElement>('[data-ss-overlay]')).some(
      (box) => box.style.display === 'block' && box.style.borderColor === 'rgba(70, 231, 111, 0.98)'
    )
  ).toBe(false);
  post.mockRestore();
});
