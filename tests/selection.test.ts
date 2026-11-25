import { expect, it } from 'vitest';
import { TabSelection } from '../src/extension/selection.js';

it('различает выбор вкладки и повторный фокус окна с той же вкладкой', () => {
  const selection = new TabSelection();
  selection.change(1, 11, true);
  selection.change(2, 21);
  expect(selection.change(2, 21, true)).toEqual({ previousTab: 21, previousWindow: 1, previousFocusedTab: 11 });
  expect(selection.change(1, 11, true)).toEqual({ previousTab: 11, previousWindow: 2, previousFocusedTab: 21 });
  expect(selection.change(1, 11, true)).toBeNull();
  expect(selection.change(1, 12)).toEqual({ previousTab: 11, previousWindow: null, previousFocusedTab: null });
  selection.forget(1);
  expect(selection.change(2, 21, true)).toBeNull();
});
