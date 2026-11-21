// Replay measured timing with synthetic encoded silence; no camera media is retained. Created with Codex.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createAdtsPacer } from "../src/adts-pacer.mjs";

const SILENCE = Buffer.from("fff16040017ffc01182007", "hex");
const measured = JSON.parse(fs.readFileSync(new URL("./fixtures/s4-audio-arrivals.json", import.meta.url)));

function fixture(bufferMs = 640) {
  let at = 0,
    id = 0;
  const timers = new Map(),
    output = [],
    errors = [],
    reports = [];
  let ended = false;
  const pacer = createAdtsPacer({
    bufferMs,
    now: () => at,
    setTimer: (fn, delay) => {
      timers.set(++id, { at: at + delay, fn });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    write: (data) => output.push({ at, data }),
    onError: (e) => errors.push(e.message),
    onStats: (s) => reports.push(s),
    end: () => {
      ended = true;
    },
  });
  function advance(target) {
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > target) break;
      timers.delete(next[0]);
      at = next[1].at;
      next[1].fn();
    }
    at = target;
  }
  return { pacer, advance, output, errors, reports, ended: () => ended, timers };
}

test("640 ms absorbs the actual 901-frame S4 arrival trace without dropping bytes or drifting", () => {
  const h = fixture();
  for (const at of measured.arrivalMs) {
    h.advance(at);
    h.pacer.push(SILENCE);
  }
  h.pacer.end();
  h.advance(measured.arrivalMs.at(-1) + 3000);
  assert.equal(h.output.length, measured.arrivalMs.length);
  assert.equal(h.output[0].at, 640);
  assert.equal(h.output.at(-1).at, 640 + (h.output.length - 1) * 64);
  assert.ok(h.output.every((v, i) => i === 0 || v.at - h.output[i - 1].at === 64));
  assert.deepEqual(Buffer.concat(h.output.map((v) => v.data)), Buffer.concat(measured.arrivalMs.map(() => SILENCE)));
  assert.equal(h.reports[0].underruns, 0);
  assert.equal(h.reports[0].cumulativeSlipMs, 0);
  assert.equal(h.ended(), true);
  assert.deepEqual(h.errors, []);
  assert.equal(h.timers.size, 0);
});

test("disconnect cancels pending output and reports its final counters once", () => {
  const h = fixture();
  h.pacer.push(SILENCE);
  h.pacer.stop();
  h.pacer.stop();
  h.advance(9000);
  assert.equal(h.output.length, 0);
  assert.equal(h.reports.length, 1);
  assert.equal(h.timers.size, 0);
});

test("a long starvation closes the audio rather than accumulating unbounded delay", () => {
  const h = fixture(128);
  h.pacer.push(SILENCE);
  h.advance(2000);
  h.pacer.push(SILENCE);
  h.advance(3000);
  assert.deepEqual(h.errors, ["audio pacing reserve exhausted"]);
  assert.equal(h.output.length, 1);
  assert.equal(h.timers.size, 0);
});

test("paced ADTS framing, stable codec configuration and queue size are enforced", () => {
  const h = fixture();
  assert.throws(() => h.pacer.push(SILENCE.subarray(0, 8)), /invalid paced/);
  h.pacer.push(SILENCE);
  const changed = Buffer.from(SILENCE);
  changed[2] = 0x5c;
  assert.throws(() => h.pacer.push(changed), /format changed/);
  assert.throws(() => h.pacer.push(Buffer.concat(Array(40).fill(SILENCE))), /queue exceeds/);
  h.pacer.stop();
});

test("multiple complete ADTS frames in one SDK payload are individually paced", () => {
  const h = fixture(128);
  h.pacer.push(Buffer.concat([SILENCE, SILENCE]));
  h.pacer.end();
  h.advance(400);
  assert.deepEqual(
    h.output.map((v) => v.at),
    [128, 192],
  );
});
