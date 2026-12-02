import test from 'node:test';
import assert from 'node:assert/strict';
import { advancePointer, queuePointerSample } from './cursorSmoothing';

test('interpolates using sender timing when two samples arrive in a burst', () => {
  const motion = queuePointerSample(undefined, { x: 0, y: 0 }, 1000, 100);
  queuePointerSample(motion, { x: 20, y: 10 }, 1042, 120);
  queuePointerSample(motion, { x: 40, y: 20 }, 1042, 140);

  assert.equal(advancePointer(motion, 1058), true);
  assert.equal(motion.position.x, 10);
  assert.equal(motion.position.y, 5);
  assert.equal(advancePointer(motion, 1078), true);
  assert.equal(motion.position.x, 30);
  assert.equal(advancePointer(motion, 1088), false);
  assert.equal(motion.position.x, 40);
});

test('resumes from the rendered position after a pause and stops at the final point', () => {
  const motion = queuePointerSample(undefined, { x: 4, y: 20 }, 1000);
  advancePointer(motion, 1200);
  queuePointerSample(motion, { x: 100, y: 50 }, 1500);

  assert.equal(advancePointer(motion, 1500), true);
  assert.equal(motion.position.x, 4);
  assert.equal(advancePointer(motion, 1524), true);
  assert.equal(motion.position.x, 52);
  assert.equal(advancePointer(motion, 1548), false);
  assert.equal(motion.position.x, 100);
});
