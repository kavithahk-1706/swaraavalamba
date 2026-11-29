/**
 * Swarāvalamba — cycle-level tala checking.
 *
 * The classifier gives a time-ordered list of events (beat, pinky, ring, ...). The app knows which
 * cycle the student is supposed to be playing (e.g. Adi: beat pinky ring middle | beat wave | beat wave).
 * alignCycle() lines the two up and says, for every expected akshara, whether it was seen, replaced by
 * something else, or not seen at all, and which events were extra. It judges the SEQUENCE, not the exact
 * time of each hit, because students hit a little early or late against the click.
 *
 * It never auto-corrects: an akshara is 'ok' only if the matching action was actually seen.
 */

/**
 * @param {Array<{t:number,name:string,conf?:number}>} events  events inside this cycle's time window
 * @param {string[]} expected  e.g. ['beat','pinky','ring','middle','beat','wave','beat','wave']
 * @returns {{slots: Array<{status:'ok'|'wrong'|'missing', got:string|null, t:number|null, conf:number}>,
 *            extras: Array<{t:number,name:string}>}}
 */
export function alignCycle(events, expected) {
  const a = expected, b = events.map(e => e.name), A = a.length, B = b.length;
  // longest common subsequence table over the suffixes
  const L = Array.from({ length: A + 1 }, () => new Int32Array(B + 1));
  for (let i = A - 1; i >= 0; i--) for (let j = B - 1; j >= 0; j--)
    L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);

  const slots = a.map(() => ({ status: 'missing', got: null, t: null, conf: 0 }));
  const extras = [];
  let i = 0, j = 0, gapSlots = [], gapEvents = [];
  const flushGap = () => {              // between two matches: pair leftovers in order as 'wrong', the rest is missing / extra
    const n = Math.min(gapSlots.length, gapEvents.length);
    for (let k = 0; k < n; k++) {
      const e = events[gapEvents[k]];
      slots[gapSlots[k]] = { status: 'wrong', got: e.name, t: e.t, conf: Math.round(100 * (e.conf ?? 0)) };
    }
    for (const k of gapEvents.slice(n)) extras.push(events[k]);
    gapSlots = []; gapEvents = [];
  };
  while (i < A || j < B) {
    if (i < A && j < B && a[i] === b[j]) {
      flushGap();
      slots[i] = { status: 'ok', got: b[j], t: events[j].t, conf: Math.round(100 * (events[j].conf ?? 0)) };
      i++; j++;
    } else if (j < B && (i === A || L[i][j + 1] >= L[i + 1][j])) gapEvents.push(j++);
    else gapSlots.push(i++);
  }
  flushGap();
  return { slots, extras };
}

/** Short plain-words description of one slot, for the results screen. */
export function describeSlot(slot, expectedName) {
  if (slot.status === 'ok') return `${expectedName} correct`;
  if (slot.status === 'wrong') return `expected ${expectedName}, saw ${slot.got}`;
  return `expected ${expectedName}, not seen`;
}
