import assert from 'node:assert/strict';
import test from 'node:test';
import { SPRING_OMEGA, isAtRest, restingSpring, stepSpring } from '../src/rules/spring.ts';

const close = (a: number, b: number, e = 1e-9) => assert.ok(Math.abs(a - b) <= e, `${a} is not ${b}`);

test('a resting spring sits on its target', () => {
  assert.deepEqual(restingSpring(7), { value: 7, velocity: 0, target: 7 });
});

test('one step follows the exact critically damped curve', () => {
  // x(t) = target + (d + (v + w d) t) e^(-w t), with d = 10, v = 3, w = 2, t = 0.5
  const s = stepSpring({ value: 15, velocity: 3, target: 5 }, 0.5, 2);
  close(s.value, 5 + (10 + 23 * 0.5) * Math.exp(-1));
  close(s.velocity, (3 - 2 * 23 * 0.5) * Math.exp(-1));
  assert.equal(s.target, 5);
});

test('the path does not depend on the refresh rate', () => {
  const start = { value: 100, velocity: -40, target: 0 };
  const once = stepSpring(start, 0.1);
  let many = start;
  for (let i = 0; i < 12; i++) many = stepSpring(many, 0.1 / 12);
  close(many.value, once.value, 1e-6);
  close(many.velocity, once.velocity, 1e-6);
});

test('it never overshoots from rest and arrives within half a second', () => {
  let s = { value: 390, velocity: 0, target: 0 };
  for (let t = 0; t < 0.5; t += 1 / 60) {
    s = stepSpring(s, 1 / 60);
    assert.ok(s.value > 0);
  }
  assert.ok(s.value < 1);
  assert.equal(SPRING_OMEGA, 18);
});

test('rest needs both position and speed to be small', () => {
  assert.equal(isAtRest({ value: 1.5, velocity: 0, target: 1 }, 0.5), true);
  assert.equal(isAtRest({ value: 1.6, velocity: 0, target: 1 }, 0.5), false);
  assert.equal(isAtRest({ value: 0.4, velocity: 0, target: 1 }, 0.5), false);
  assert.equal(isAtRest({ value: 1, velocity: -10, target: 1 }, 0.5), true);
  assert.equal(isAtRest({ value: 1, velocity: -10.1, target: 1 }, 0.5), false);
});
