import assert from 'node:assert/strict';
import test from 'node:test';
import { bindPerformanceChoice, performanceAllowed } from './consent.ts';

function fixture() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const win = Object.assign(new EventTarget(), {
    localStorage: storage,
    navigator: { doNotTrack: '0' },
  });
  const box = Object.assign(new EventTarget(), { checked: false, disabled: true });
  const status = {
    textContent: '',
    dataset: { on: 'On', off: 'Off', blocked: 'Blocked', error: 'Failed' },
  };
  const bind = () =>
    bindPerformanceChoice(
      win as unknown as Window,
      box as unknown as HTMLInputElement,
      status as unknown as HTMLElement,
    );
  const allowed = () => performanceAllowed(win as unknown as Window);
  const change = (checked: boolean) => {
    box.checked = checked;
    box.dispatchEvent(new Event('change'));
  };
  return { values, storage, win, box, status, bind, allowed, change };
}
test('a separate privacy choice, reload, revocation and browser overrides', () => {
  const f = fixture();
  f.bind();
  assert.equal(f.box.disabled, false);
  assert.equal(f.allowed(), false);
  f.change(true);
  assert.equal(f.allowed(), true);
  assert.equal(f.status.textContent, 'On');
  assert.deepEqual([...f.values.values()], ['yes']);
  f.box.checked = false;
  f.win.dispatchEvent(new Event('pageshow'));
  assert.equal(f.box.checked, true);
  f.win.navigator.doNotTrack = '1';
  f.win.dispatchEvent(new Event('pageshow'));
  assert.equal(f.allowed(), false);
  assert.equal(f.status.textContent, 'Blocked');
  assert.equal(f.box.disabled, false);
  f.change(false);
  assert.equal(f.values.size, 0);
  assert.equal(f.allowed(), false);
  f.win.navigator.doNotTrack = '0';
  f.win.dispatchEvent(new Event('pageshow'));
  assert.equal(f.box.checked, false);
  f.change(true);
  f.values.clear();
  f.win.dispatchEvent(new Event('storage'));
  assert.equal(f.box.checked, false);
});
test('blocked local storage is never presented as a saved consent', () => {
  const f = fixture();
  f.bind();
  f.storage.setItem = () => {
    throw Error('blocked');
  };
  f.change(true);
  assert.equal(f.box.checked, false);
  assert.equal(f.status.textContent, 'Failed');
  assert.equal(f.allowed(), false);
  Object.defineProperty(f.win, 'localStorage', {
    get() {
      throw Error('blocked');
    },
  });
  f.win.dispatchEvent(new Event('pageshow'));
  assert.equal(f.box.disabled, true);
  assert.equal(f.allowed(), false);
});
