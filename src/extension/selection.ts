interface SelectionChange {
  previousTab: number | null;
  previousWindow: number | null;
  previousFocusedTab: number | null;
}

export class TabSelection {
  private readonly tabs = new Map<number, number>();
  private focusedWindow: number | null = null;

  change(window: number, tab: number, focused = false): SelectionChange | null {
    const previousTab = this.tabs.get(window) ?? null;
    const previousWindow = focused && this.focusedWindow !== window ? this.focusedWindow : null;
    const previousFocusedTab = previousWindow === null ? null : this.tabs.get(previousWindow) ?? null;
    if (focused) this.focusedWindow = window;
    this.tabs.set(window, tab);
    if (previousTab === tab && previousWindow === null) return null;
    return { previousTab, previousWindow, previousFocusedTab };
  }

  forget(window: number): void {
    this.tabs.delete(window);
    if (this.focusedWindow === window) this.focusedWindow = null;
  }
}
