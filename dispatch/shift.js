import { areas, fleet, points, station } from '../watershed/terrain.js';
import { authorizeReservation } from './candidates.js';
import { actionNames, continuing, shiftOf, totals, verifyAmounts } from './quantities.js';
import { ensure, integer, note, person, revision } from './input.js';

export function freshDay() {
  return { revision: 0, shift: 1, now: 0, stock: station.water, next: 1, trips: {}, events: [],
    shifts: { 1: { startWater: station.water, regained: 0, relief: null } } };
}

function runState(trip, needed) {
  ensure(trip.status === needed, 'phase', '本趟状态已变化，请核对办理顺序', 409, { current: trip.status });
}
function atTime(day, raw) {
  return integer(raw.at, '现场分钟', day.now, 1440);
}

const commands = {
  reserve(day, raw) {
    const options = authorizeReservation(day, raw);
    const id = 'T' + String(day.next++).padStart(4, '0');
    const trip = {
      id, plot: options.plot, vehicle: options.vehicle, liters: raw.liters,
      slot: options.at, until: options.end, route: options.route, loadMinutes: options.load,
      status: 'reserved', acceptedAt: day.now, at: day.now, drawnAt: null, deliveredAt: null,
      cargo: 0, actual: 0, returned: 0, loss: 0, shift: shiftOf(day),
    };
    day.trips[id] = trip;
    return { trip, amount: trip.liters };
  },
  cancel(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    trip.status = 'cancelled';
    return { trip, amount: trip.liters };
  },
  draw(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    ensure(raw.at >= trip.slot && raw.at <= trip.slot + trip.loadMinutes,
      'slot', '未到取水窗口或预约已过时，需撤回再约', 409, { from: trip.slot, to: trip.slot + trip.loadMinutes });
    const busy = Object.values(day.trips).find(row => row.vehicle === trip.vehicle && row.id !== trip.id
      && continuing.has(row.status) && row.status !== 'reserved');
    ensure(!busy, 'occupied', '车辆仍承担上一趟补水', 409, { trip: busy?.id });
    ensure(day.stock >= trip.liters, 'stock', '井边实物不足', 409);
    trip.drawnAt = raw.at;
    trip.cargo = trip.liters;
    day.stock -= trip.liters;
    trip.status = 'loaded';
    return { trip, amount: trip.liters };
  },
  deliver(day, raw, trip) {
    runState(trip, 'loaded');
    const at = atTime(day, raw);
    const actual = integer(raw.actual, '交收水量', 0, trip.cargo);
    const earliest = trip.notBefore ?? (trip.drawnAt + trip.route.out.minutes);
    ensure(at >= earliest, 'early', '预计尚未到达地块', 409, { earliest });
    trip.status = 'delivered';
    trip.actual = actual;
    trip.cargo -= actual;
    trip.deliveredAt = at;
    trip.actualShift = shiftOf(day);
    delete trip.notBefore;
    return { trip, amount: actual };
  },
  settle(day, raw, trip) {
    runState(trip, 'delivered');
    const at = atTime(day, raw);
    const earliest = trip.notBefore ?? (trip.deliveredAt + trip.route.back.minutes);
    ensure(at >= earliest, 'early', '预计尚未返回井口', 409, { earliest });
    const back = integer(raw.back, '回井水量', 0, trip.cargo);
    trip.returned = back;
    trip.loss = trip.cargo - back;
    trip.status = 'closed';
    trip.cargo = 0;
    day.stock += back;
    delete trip.notBefore;
    const book = day.shifts?.[shiftOf(day)];
    if ((trip.shift ?? 1) !== shiftOf(day) && book) book.regained += back;
    return { trip, amount: back };
  },
  handover(day, raw) {
    const at = atTime(day, raw);
    const relief = person(raw.relief);
    const stock = integer(raw.stock, '盘点井水', 0, 20000);
    const oldShift = shiftOf(day);
    const out = Object.values(day.trips).filter(row => row.status === 'loaded' || row.status === 'delivered');
    ensure(Array.isArray(raw.trucks), 'carry', '请逐车确认在途水量', 422);
    const seen = new Set();
    for (const item of raw.trucks) {
      ensure(item && typeof item === 'object' && !Array.isArray(item)
        && Object.hasOwn(day.trips, item.id), 'carry', '交接趟次不存在', 404);
      const trip = day.trips[item.id];
      ensure(trip.status === 'loaded' || trip.status === 'delivered', 'carry',
        '只有未回井的趟次需要交接', 409, { trip: trip.id });
      ensure(!seen.has(trip.id), 'carry', '同一趟重复交接', 409, { trip: trip.id });
      seen.add(trip.id);
      const cargo = integer(item.cargo, '在途水量', 0, trip.cargo);
      ensure(cargo === trip.cargo, 'carry', '在途水量与账面不符，请先核对再交接', 409,
        { trip: trip.id, ledger: trip.cargo });
    }
    const missed = out.find(row => !seen.has(row.id));
    ensure(!missed, 'carry', '尚有在途车辆未交接确认', 409, { trip: missed?.id });

    const newShift = oldShift + 1;
    const changes = [];
    for (const trip of Object.values(day.trips)) {
      if (trip.status !== 'reserved') continue;
      trip.status = 'released';
      changes.push({ trip, action: 'release', amount: trip.liters, at, shift: oldShift,
        prior: true, extra: { toShift: newShift } });
    }
    for (const trip of out) {
      const due = trip.notBefore ?? (trip.status === 'delivered'
        ? trip.deliveredAt + trip.route.back.minutes
        : trip.drawnAt + trip.route.out.minutes);
      trip.notBefore = Math.max(0, due - at);
      trip.carriedAt = at;
      changes.push({ trip, action: 'handover', amount: trip.cargo, at, shift: oldShift,
        prior: true, extra: { toShift: newShift, relief } });
    }
    day.shift = newShift;
    day.stock = stock;
    day.shifts = { ...(day.shifts ?? { [oldShift]: { startWater: station.water, regained: 0, relief: null } }),
      [newShift]: { startWater: stock, regained: 0, relief, fromShift: oldShift, handoverAt: at } };
    changes.push({ trip: null, action: 'inventory', amount: stock, at: 0, shift: newShift,
      extra: { fromShift: oldShift, relief } });
    return { changes, now: 0 };
  },
};

export function record(input, raw) {
  revision(raw.revision, input.revision);
  ensure(Object.hasOwn(commands, raw.action), 'action', '不支持这项办理', 404);
  const reason = note(raw.note);
  const direct = raw.action === 'reserve' || raw.action === 'handover';
  const trip = direct ? undefined : Object.hasOwn(input.trips, raw.id) && input.trips[raw.id];
  ensure(direct || trip, 'trip', '找不到该趟补水任务', 404);

  const day = structuredClone(input);
  const outcome = commands[raw.action](day, raw, trip ? day.trips[trip.id] : undefined);
  const changes = outcome.changes ?? [{ trip: outcome.trip, action: raw.action, amount: outcome.amount }];
  day.revision++;
  day.now = outcome.now ?? (raw.action === 'reserve' ? day.now : raw.at);
  const report = verifyAmounts(day);
  const closing = outcome.changes ? totals(input) : null;
  const entries = [];
  for (const change of changes) {
    if (change.trip) change.trip.at = change.at ?? day.now;
    const figures = change.prior && closing ? closing : report;
    const entry = {
      seq: day.revision, shift: change.shift ?? shiftOf(day), trip: change.trip?.id ?? null,
      action: change.action, label: actionNames[change.action], at: change.at ?? day.now,
      plot: change.trip ? points[change.trip.plot].name : null,
      vehicle: change.trip ? fleet[change.trip.vehicle].name : null,
      amount: change.amount, status: change.trip?.status ?? null, note: reason,
      available: figures.usable, inTransit: figures.onTruck, accounted: figures.ledgerWater,
      ...change.extra,
    };
    day.events.push(entry);
    entries.push(entry);
  }
  const last = changes.at(-1);
  return { day, receipt: { revision: day.revision, id: last?.trip?.id ?? null, shift: shiftOf(day),
    plot: last?.trip ? areas[last.trip.plot].id : null, status: last?.trip?.status ?? null,
    event: entries.at(-1) } };
}
