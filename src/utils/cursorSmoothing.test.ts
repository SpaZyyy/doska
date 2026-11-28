import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pagePointToViewportOffset,
  stepCursorSmoothing,
  updateCursorTarget,
} from './cursorSmoothing';

test('updateCursorTarget snaps on initial appearance and preserves current on continuous motion', () => {
  const first = updateCursorTarget(
    undefined,
    { x: 100, y: 200, pageId: 'page:1', color: '#0EA5E9', visible: true },
    1000
  );
  assert.equal(first.currentX, 100);
  assert.equal(first.currentY, 200);
  assert.equal(first.targetX, 100);
  assert.equal(first.targetY, 200);

  const second = updateCursorTarget(
    first,
    { x: 260, y: 320, pageId: 'page:1', color: '#0EA5E9', visible: true },
    1030
  );
  assert.equal(second.currentX, 100);
  assert.equal(second.currentY, 200);
  assert.equal(second.targetX, 260);
  assert.equal(second.targetY, 320);
});

test('updateCursorTarget snaps across large jumps after idle period or page switch', () => {
  const initial = updateCursorTarget(
    undefined,
    { x: 10, y: 10, pageId: 'page:1', color: '#10B981', visible: true },
    1000
  );

  // Idle > 400ms and distance > 900px -> snaps instead of flying across canvas
  const afterIdleJump = updateCursorTarget(
    initial,
    { x: 1500, y: 1200, pageId: 'page:1', color: '#10B981', visible: true },
    1600
  );
  assert.equal(afterIdleJump.currentX, 1500);
  assert.equal(afterIdleJump.currentY, 1200);

  // Page switch -> snaps immediately
  const afterPageSwitch = updateCursorTarget(
    afterIdleJump,
    { x: 50, y: 60, pageId: 'page:2', color: '#10B981', visible: true },
    1620
  );
  assert.equal(afterPageSwitch.currentX, 50);
  assert.equal(afterPageSwitch.currentY, 60);
});

test('stepCursorSmoothing is monotonic, overshoot-free, frame-rate-independent, and settles', () => {
  const a = updateCursorTarget(
    undefined,
    { x: 0, y: 0, pageId: 'page:1', color: '#0EA5E9', visible: true },
    0
  );
  const state60Hz = updateCursorTarget(
    a,
    { x: 200, y: 100, pageId: 'page:1', color: '#0EA5E9', visible: true },
    20
  );
  const state120Hz = { ...state60Hz };

  // One 60Hz frame (16ms) vs two 120Hz frames (8ms + 8ms) must produce identical positions
  stepCursorSmoothing(state60Hz, 0.016, 20);
  stepCursorSmoothing(state120Hz, 0.008, 20);
  stepCursorSmoothing(state120Hz, 0.008, 20);

  assert.ok(Math.abs(state60Hz.currentX - state120Hz.currentX) < 1e-9);
  assert.ok(Math.abs(state60Hz.currentY - state120Hz.currentY) < 1e-9);
  assert.ok(state60Hz.currentX > 0 && state60Hz.currentX < 200);

  // Converges smoothly and settles without overshoot
  let settled = false;
  let prevX = state60Hz.currentX;
  for (let i = 0; i < 60; i++) {
    const res = stepCursorSmoothing(state60Hz, 0.016, 20);
    assert.ok(state60Hz.currentX >= prevX && state60Hz.currentX <= 200);
    prevX = state60Hz.currentX;
    if (res.settled) {
      settled = true;
      break;
    }
  }
  assert.equal(settled, true);
  assert.equal(state60Hz.currentX, 200);
  assert.equal(state60Hz.currentY, 100);
});

test('pagePointToViewportOffset projects page coordinates accurately under pan and zoom', () => {
  const identity = pagePointToViewportOffset(150, 240, { x: 0, y: 0, z: 1 });
  assert.deepEqual(identity, { x: 150, y: 240 });

  const zoomedPanned = pagePointToViewportOffset(150, 240, { x: -50, y: 10, z: 2 });
  assert.deepEqual(zoomedPanned, { x: 200, y: 500 });
});
