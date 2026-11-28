import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampSplitPercent,
  computeZoomedCamera,
  formatDurationMs,
  formatParticipantCount,
  resolveOrCreateRoomId,
} from './splitMath';

test('clamps split percentages within bounds', () => {
  assert.equal(clampSplitPercent(50), 50);
  assert.equal(clampSplitPercent(5, 22, 78), 22);
  assert.equal(clampSplitPercent(95, 22, 78), 78);
  assert.equal(clampSplitPercent(Number.NaN), 50);
});

test('resolves existing valid room ID or generates a new one', () => {
  const existing = resolveOrCreateRoomId('?room=py_lesson_99', () => 'generated01');
  assert.deepEqual(existing, { roomId: 'py_lesson_99', generated: false });

  const missing = resolveOrCreateRoomId('', () => 'generated01');
  assert.deepEqual(missing, { roomId: 'generated01', generated: true });

  const invalid = resolveOrCreateRoomId('?room=../../bad', () => 'generated02');
  assert.deepEqual(invalid, { roomId: 'generated02', generated: true });
});

test('formats Russian participant counts and durations accurately', () => {
  assert.equal(formatParticipantCount(1), '1 участник');
  assert.equal(formatParticipantCount(2), '2 участника');
  assert.equal(formatParticipantCount(4), '4 участника');
  assert.equal(formatParticipantCount(5), '5 участников');
  assert.equal(formatParticipantCount(11), '11 участников');
  assert.equal(formatParticipantCount(21), '21 участник');

  assert.equal(formatDurationMs(85), '85 мс');
  assert.equal(formatDurationMs(1420), '1.42 с');
});

test('computeZoomedCamera zooms in/out while anchoring the page point under the pointer', () => {
  const initial = { x: 40, y: -20, z: 1 };
  const pointer = { x: 300, y: 200 };
  const viewport = { left: 50, top: 48 };

  const localX = pointer.x - viewport.left;
  const localY = pointer.y - viewport.top;
  const pageBeforeX = localX / initial.z - initial.x;
  const pageBeforeY = localY / initial.z - initial.y;

  // Wheel up (negative deltaY) zooms in
  const zoomedIn = computeZoomedCamera(initial, pointer, viewport, -120);
  assert.ok(zoomedIn.z > initial.z, 'Expected negative deltaY to zoom in');

  const pageAfterX = localX / zoomedIn.z - zoomedIn.x;
  const pageAfterY = localY / zoomedIn.z - zoomedIn.y;
  assert.ok(Math.abs(pageAfterX - pageBeforeX) < 1e-6);
  assert.ok(Math.abs(pageAfterY - pageBeforeY) < 1e-6);

  // Wheel down (positive deltaY) zooms out
  const zoomedOut = computeZoomedCamera(initial, pointer, viewport, 120);
  assert.ok(zoomedOut.z < initial.z, 'Expected positive deltaY to zoom out');

  // Clamping at boundaries
  const atMax = computeZoomedCamera({ x: 0, y: 0, z: 8 }, pointer, viewport, -120);
  assert.equal(atMax.z, 8);
  const atMin = computeZoomedCamera({ x: 0, y: 0, z: 0.1 }, pointer, viewport, 120);
  assert.equal(atMin.z, 0.1);
});
