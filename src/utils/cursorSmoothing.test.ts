import test from 'node:test';
import assert from 'node:assert/strict';
import { advancePointer, queuePointerSample } from './cursorSmoothing';

test('preserves sender timing and interpolates through a sample with continuous speed', () => {
  const motion = queuePointerSample(undefined, { x: 0, y: 0 }, 1000, 100);
  queuePointerSample(motion, { x: 20, y: 10 }, 1060, 120);
  queuePointerSample(motion, { x: 40, y: 20 }, 1060, 140);
  queuePointerSample(motion, { x: 60, y: 30 }, 1060, 160);

  advancePointer(motion, 1099);
  const before = motion.position.x;
  advancePointer(motion, 1100);
  assert.equal(motion.position.x, 20);
  advancePointer(motion, 1101);
  const after = motion.position.x;
  assert.ok(Math.abs((20 - before) - (after - 20)) < 0.05);

  advancePointer(motion, 1110);
  assert.equal(motion.position.x, 30);
  assert.equal(motion.position.y, 15);
  assert.equal(advancePointer(motion, 1140), false);
  assert.equal(motion.position.x, 60);
});

test('starts and stops gently and does not overshoot a sharp reversal', () => {
  const motion = queuePointerSample(undefined, { x: 0, y: 0 }, 1000);
  queuePointerSample(motion, { x: 20, y: 30 }, 1020);
  queuePointerSample(motion, { x: 0, y: 15 }, 1040);
  advancePointer(motion, 1081);
  assert.ok(motion.position.x > 0 && motion.position.x < 0.5);
  for (let time = 1082; time < 1120; time++) {
    advancePointer(motion, time);
    assert.ok(motion.position.x >= 0 && motion.position.x <= 20);
    assert.ok(motion.position.y >= 0 && motion.position.y <= 30);
  }
  assert.ok(motion.position.x < 0.5);
  assert.equal(advancePointer(motion, 1120), false);
  assert.equal(motion.position.x, 0);
});

test('resumes from the last rendered position after a long gap', () => {
  const motion = queuePointerSample(undefined, { x: 4, y: 20 }, 1000);
  advancePointer(motion, 1200);
  queuePointerSample(motion, { x: 100, y: 50 }, 1500);

  assert.equal(advancePointer(motion, 1500), true);
  assert.equal(motion.position.x, 4);
  assert.equal(advancePointer(motion, 1540), true);
  assert.equal(motion.position.x, 52);
  assert.equal(advancePointer(motion, 1580), false);
  assert.equal(motion.position.x, 100);
});

test('a late future sample does not change a segment already on screen', () => {
  const motion = queuePointerSample(undefined, { x: 0, y: 0 }, 1000, 100);
  queuePointerSample(motion, { x: 20, y: 0 }, 1020, 120);
  advancePointer(motion, 1090);
  const displayed = motion.position.x;
  queuePointerSample(motion, { x: 40, y: 0 }, 1090, 140);
  advancePointer(motion, 1090);
  assert.equal(motion.position.x, displayed);
  advancePointer(motion, 1091);
  assert.ok(motion.position.x > displayed);
});
