// Preloaded into a Node test suite with NODE_OPTIONS="--import <this file>": moves JavaScript's Date by
// TIMEBOMB_OFFSET_MS milliseconds. Only "now" moves: Date.now(), new Date() and Date() without arguments.
// Everything else is the real Date (parse, UTC, explicit-argument constructors, instanceof, toString), and
// performance.now, timers and process.hrtime are left alone.
const offset = Number(process.env.TIMEBOMB_OFFSET_MS) || 0;
const RealDate = globalThis.Date;
const now = () => RealDate.now() + offset;

function Date(...args) {
  if (!new.target) return new RealDate(now()).toString();
  return Reflect.construct(RealDate, args.length === 0 ? [now()] : args, new.target);
}

Object.setPrototypeOf(Date, RealDate);
Object.defineProperty(Date, 'length', { value: RealDate.length });
Object.defineProperty(Date, 'prototype', { value: RealDate.prototype, writable: false });
Object.defineProperty(RealDate.prototype, 'constructor', { value: Date, writable: true, configurable: true });
Object.defineProperty(Date, 'now', { value: now, writable: true, configurable: true });
globalThis.Date = Date;
