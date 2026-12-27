import { expect, test } from 'vitest';
import {
  groupSceneStops,
  sceneTrack,
  trackFraction,
} from '../web/features/reader/scene-progress.js';

test('scene progress starts at the current article and ends when its last line is visible', () => {
  const reader = {
    clientHeight: 600,
    scrollTop: 1500,
    getBoundingClientRect: () => ({ top: 80 }),
  } as HTMLElement;
  const source = {
    closest: () => null,
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: -420, height: 2600 }),
  } as unknown as HTMLElement;
  const track = sceneTrack(reader, source)!;
  expect(trackFraction(track, 400)).toBe(0);
  expect(trackFraction(track)).toBe(0.25);
  expect(trackFraction(track, 3000)).toBe(1);
  expect(trackFraction(track, 4050)).toBe(1);
  expect(sceneTrack({ ...reader, clientHeight: 3000 }, source)).toBeNull();
});

test('a theme with its own scrollport tracks the manuscript independently of the outer page', () => {
  const body = { clientHeight: 300, scrollHeight: 1900, scrollTop: 800 } as HTMLElement;
  const source = { closest: () => null, querySelector: () => body } as unknown as HTMLElement;
  const track = sceneTrack({ scrollTop: 0 } as HTMLElement, source)!;
  expect(track.viewport).toBe(body);
  expect(trackFraction(track)).toBe(0.5);
  expect(trackFraction(track, 1600)).toBe(1);
});

test('coincident and edge markers stay reachable without overlapping hit targets', () => {
  const stops = [0, 0, 0.01, 0.4, 0.41, 0.5, 0.98, 1].map((fraction, index) => ({
    id: String(index),
    label: '표시',
    fraction,
  }));
  for (const length of [108, 220, 284, 512]) {
    const groups = groupSceneStops(stops, length);
    expect(groups.flatMap(({ marks }) => marks)).toEqual(stops);
    expect(groups[0].marks).toEqual(stops.slice(0, 3));
    expect(groups[0].center).toBeGreaterThanOrEqual(12);
    expect(groups.at(-1)!.center).toBeLessThanOrEqual(length - 12);
    for (let i = 1; i < groups.length; i++)
      expect(groups[i].center - groups[i - 1].center).toBeGreaterThanOrEqual(24);
  }
});

test('mobile stops leave room for full touch targets at both ends of the slider', () => {
  const stops = [0, 0.1, 0.4, 0.55, 0.7, 1].map((fraction, index) => ({
    id: String(index),
    label: '삽화',
    fraction,
  }));
  const groups = groupSceneStops(stops, 240, 44);
  expect(groups.map(({ center }) => center)).toEqual([22, 96, 168, 218]);
  expect(groups.flatMap(({ marks }) => marks)).toEqual(stops);
});
