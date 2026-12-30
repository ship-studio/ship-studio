import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeyframesNameChip, keyframesName } from './KeyframesNameChip';
// Keep plain CSS imports so Vitest's changed-test tracer can resolve the dependencies.
import '../../styles/features/css-cascade/cards.css';
import '../../styles/features/css-cascade/chips.css';
import cardsCss from '../../styles/features/css-cascade/cards.css?raw';
import chipsCss from '../../styles/features/css-cascade/chips.css?raw';

describe('keyframesName', () => {
  it('strips the at-keyword, vendor prefix included', () => {
    expect(keyframesName('@keyframes fadeIn')).toBe('fadeIn');
    expect(keyframesName('@-webkit-keyframes  spin ')).toBe('spin');
  });
});

describe('KeyframesNameChip layout', () => {
  let style: HTMLStyleElement | null = null;
  afterEach(() => {
    style?.remove();
    style = null;
  });

  function renderInSelectorField(name: string) {
    // Same order as src/styles/index.css: cards.css, then chips.css.
    style = document.createElement('style');
    style.textContent = `${cardsCss}\n${chipsCss}`;
    document.head.appendChild(style);
    render(
      <div className="ss-cascade-card__selector-field">
        <KeyframesNameChip name={name} onCommit={vi.fn()} />
      </div>
    );
    return screen.getByRole('button');
  }

  function matchingRules(element: Element): CSSStyleRule[] {
    return Array.from(style?.sheet?.cssRules ?? [])
      .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule)
      .filter((rule) => element.matches(rule.selectorText));
  }

  it('is not capped by the media tone 45% that clipped it to "@keyfra"', () => {
    // 45% resolves against the shrink-to-fit selector field — the chip's own
    // label — so any percentage cap below 100% cuts the `@keyframes` keyword.
    // chips.css loads after cards.css, so at equal specificity its media-tone
    // `max-width: 45%` wins. jsdom drops the `min(var(...), 100%)` that should
    // replace it, so compare the two rules' specificity rather than the
    // computed value (the real rendering is checked in a browser).
    const chip = renderInSelectorField('fadeIn');
    const specificity = (selector: string) => (selector.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length;
    const rules = matchingRules(chip).filter((rule) => rule.cssText.includes('max-width'));
    const ownRule = rules.find((rule) => rule.selectorText.includes('ss-keyframes-name-chip'));
    const toneRule = rules.find((rule) =>
      /^\.ss-cascade-chip\[data-tone=['"]media['"]\]$/.test(rule.selectorText)
    );
    expect(toneRule?.style.getPropertyValue('max-width')).toBe('45%');
    expect(ownRule).toBeDefined();
    expect(specificity(ownRule!.selectorText)).toBeGreaterThan(specificity(toneRule!.selectorText));
  });

  it('never shrinks the @keyframes keyword; only the name ellipsizes', () => {
    renderInSelectorField('a-really-long-animation-name');
    const keyword = screen.getByText('@keyframes');
    // jsdom does not compute flex-shrink, so read it from the matching rules.
    const shrinks = matchingRules(keyword)
      .map((rule) => rule.style.getPropertyValue('flex-shrink'))
      .filter(Boolean);
    expect(shrinks).toContain('0');
    const name = screen.getByText('a-really-long-animation-name');
    expect(getComputedStyle(name).textOverflow).toBe('ellipsis');
  });
});
