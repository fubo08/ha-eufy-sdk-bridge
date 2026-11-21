// Pace complete ADTS frames by sample count; never rewrite media or the video clock.
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export function createAdtsPacer({
  bufferMs,
  write,
  end,
  onError,
  onStats = () => {},
  now = () => performance.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const queue = [];
  const stats = {
    bufferMs,
    inputFrames: 0,
    outputFrames: 0,
    underruns: 0,
    cumulativeSlipMs: 0,
    maxQueuedMs: 0,
    maxInputGapMs: 0,
    maxOutputGapMs: 0,
    firstOutputDelayMs: null,
  };
  let timer,
    deadline,
    firstAt,
    lastInput,
    lastOutput,
    format,
    bytes = 0,
    queuedMs = 0;
  let closed = false,
    ended = false;
  function stop() {
    if (closed) return;
    closed = true;
    clearTimer(timer);
    queue.length = 0;
    onStats({ ...stats });
  }
  function fail(error) {
    stop();
    onError(error);
  }
  function schedule() {
    if (closed || timer !== undefined) return;
    if (!queue.length) {
      if (ended) {
        stop();
        end();
      }
      return;
    }
    timer = setTimer(tick, Math.max(0, Math.ceil(deadline - now())));
  }
  function tick() {
    timer = undefined;
    if (closed || !queue.length) return;
    const at = now(),
      unit = queue.shift();
    const late = Math.max(0, at - deadline);
    if (late >= unit.ms / 2) {
      stats.underruns++;
      stats.cumulativeSlipMs += late;
      if (stats.cumulativeSlipMs > bufferMs) return fail(new Error("audio pacing reserve exhausted"));
      deadline = at;
    }
    bytes -= unit.data.length;
    queuedMs -= unit.ms;
    stats.outputFrames++;
    stats.firstOutputDelayMs ??= at - firstAt;
    if (lastOutput !== undefined) stats.maxOutputGapMs = Math.max(stats.maxOutputGapMs, at - lastOutput);
    lastOutput = at;
    // Never flush late frames as a burst. Any extra delay is measured and bounded.
    deadline += unit.ms;
    try {
      write(unit.data);
    } catch (error) {
      return fail(error);
    }
    schedule();
  }
  return {
    stop,
    end() {
      ended = true;
      schedule();
    },
    push(data) {
      if (closed || ended) return;
      const at = now();
      firstAt ??= at;
      deadline ??= at + bufferMs;
      if (lastInput !== undefined) stats.maxInputGapMs = Math.max(stats.maxInputGapMs, at - lastInput);
      lastInput = at;
      for (let pos = 0; pos < data.length;) {
        if (pos + 7 > data.length || data[pos] !== 255 || (data[pos + 1] & 246) !== 240)
          throw new Error("audio pacing requires complete ADTS frames");
        const rate = RATES[(data[pos + 2] >> 2) & 15];
        const size = ((data[pos + 3] & 3) << 11) | (data[pos + 4] << 3) | (data[pos + 5] >> 5);
        const header = data[pos + 1] & 1 ? 7 : 9;
        if (!rate || size <= header || pos + size > data.length) throw new Error("invalid paced ADTS frame");
        const current = `${data[pos + 1] & 8}:${data[pos + 2] & 253}:${data[pos + 3] & 192}`;
        format ??= current;
        if (format !== current) throw new Error("paced ADTS format changed");
        const ms = (1024 * ((data[pos + 6] & 3) + 1) * 1000) / rate;
        if (bytes + size > 256 * 1024 || queuedMs + ms > 2000) throw new Error("audio pacing queue exceeds its bound");
        queue.push({ data: data.subarray(pos, pos + size), ms });
        bytes += size;
        queuedMs += ms;
        stats.inputFrames++;
        stats.maxQueuedMs = Math.max(stats.maxQueuedMs, queuedMs);
        pos += size;
      }
      schedule();
    },
  };
}
