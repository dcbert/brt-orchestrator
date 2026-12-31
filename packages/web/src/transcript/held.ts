// One value outside React: only what reads it renders again, not the long list around it.
export class Held<T> {
  private listeners = new Set<() => void>();
  private value: T;
  constructor(value: T) {
    this.value = value;
  }
  get = (): T => this.value;
  set = (value: T) => {
    if (value === this.value) return;
    this.value = value;
    for (const l of this.listeners) l();
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
}
