// Preloaded into a Node test suite with NODE_OPTIONS="--import <this file>": moves JavaScript's Date by
// TIMEBOMB_OFFSET_MS milliseconds. Only "now" moves: Date.now(), new Date() and Date() without arguments.
// Everything else is the real Date (parse, UTC, explicit-argument constructors, instanceof, toString), and
// performance.now, timers and process.hrtime are left alone.
const offset = Number(process.env.TIMEBOMB_OFFSET_MS) || 0;
const RealDate = globalThis.Date;
const now = () => RealDate.now() + offset;

function ShiftedDate(...args) {
  if (!new.target) return new RealDate(now()).toString();
  return Reflect.construct(RealDate, args.length === 0 ? [now()] : args, new.target);
}

Object.setPrototypeOf(ShiftedDate, RealDate);
Object.defineProperty(ShiftedDate, 'name', { value: RealDate.name });
Object.defineProperty(ShiftedDate, 'length', { value: RealDate.length });
Object.defineProperty(ShiftedDate, 'prototype', { value: RealDate.prototype, writable: false });
Object.defineProperty(RealDate.prototype, 'constructor', { value: ShiftedDate, writable: true, configurable: true });
Object.defineProperty(ShiftedDate, 'now', { value: now, writable: true, configurable: true });
globalThis.Date = ShiftedDate;
