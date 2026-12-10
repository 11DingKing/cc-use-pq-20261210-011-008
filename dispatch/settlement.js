import { fleet, points } from '../watershed/terrain.js';
import { selected } from './input.js';
import { phaseNames, shiftOf } from './quantities.js';

function checkpoints(trip, events) {
  const expected = [
    ['reserve', '预约', trip.acceptedAt],
    ['draw', '取水', trip.slot + trip.loadMinutes],
    ['deliver', '送达', trip.slot + trip.loadMinutes + trip.route.out.minutes + trip.route.watering],
    ['settle', '回井', trip.until],
  ];
  const rows = new Map(events.filter(row => row.action !== 'handover').map(row => [row.action, row]));
  const base = expected.map(([action, label, target]) => {
    const actual = rows.get(action);
    return {
      action, label, target, actual: actual?.at ?? null, seq: actual?.seq ?? null,
      amount: actual?.amount ?? null, note: actual?.note ?? null,
      shift: actual?.shift ?? trip.shift ?? 1,
      delay: actual ? actual.at - target : null,
    };
  });
  const handovers = events.filter(row => row.action === 'handover').map(row => ({
    action: 'handover', label: row.label, target: null, actual: row.at, seq: row.seq,
    amount: row.amount, note: row.note, shift: row.shift ?? 1, relief: row.relief ?? null,
    delay: null,
  }));
  const merged = [];
  let pending = 0;
  for (const row of base) {
    while (pending < handovers.length && row.seq !== null && handovers[pending].seq < row.seq) {
      merged.push(handovers[pending++]);
    }
    merged.push(row);
  }
  while (pending < handovers.length) {
    const lastDone = merged.reduce((mark, row, index) => row.seq === null ? mark : index, -1);
    merged.splice(lastDone + 1, 0, handovers[pending++]);
  }
  return merged;
}

function measures(trip) {
  const measured = trip.status === 'closed' || trip.status === 'delivered';
  return {
    requested: trip.liters,
    loaded: trip.drawnAt === null ? null : trip.liters,
    received: measured ? trip.actual : null,
    returned: trip.status === 'closed' ? trip.returned : null,
    lost: trip.status === 'closed' ? trip.loss : null,
    onTruck: trip.cargo,
    deficit: measured ? trip.liters - trip.actual : null,
  };
}

function findings(trip, day) {
  if (trip.status === 'cancelled') return [{ kind: 'released', text: '预约已撤回，未扣井水。' }];
  const origin = trip.shift ?? 1;
  const carried = origin !== shiftOf(day);
  if (trip.status === 'released') {
    return [{ kind: 'released', text: '预约在第 ' + origin + ' 班结束时仍未取水，已随班次交接释放，水量归入新班盘点。' }];
  }
  if (trip.status === 'reserved' && day.now > trip.slot + trip.loadMinutes) {
    return [{ kind: 'window', text: '该预约取水窗口已过，井水仍为此趟保留。' }];
  }
  const result = [];
  if (carried && trip.status === 'closed') {
    result.push({ kind: 'carried', text: '第 ' + origin + ' 班在途水已回井：' + trip.returned
      + ' 升列入本班可用' + (trip.loss ? '，' + trip.loss + ' 升按回井清点归为损耗。' : '，无损耗。') });
  }
  if (carried && trip.status !== 'closed') {
    result.push({ kind: 'carried', text: '本趟为第 ' + origin + ' 班在途，车载 ' + trip.cargo
      + ' 升待车辆实际返井后清点，暂不结清。' });
  }
  if (trip.deliveredAt !== null && trip.actual < trip.liters) {
    result.push({ kind: 'short', text: '该地块的实际收水低于预约，未送足部分已恢复可承诺。' });
  }
  if (!carried && trip.status === 'closed' && trip.loss) {
    result.push({ kind: 'loss', text: '出井水量中有 ' + trip.loss + ' 升按回井清点归为损耗。' });
  }
  if (!carried && trip.status === 'delivered' && trip.at + trip.route.back.minutes > trip.until) {
    result.push({ kind: 'returning', text: '按推荐返程预计晚于预约时段，车辆仍在外。' });
  }
  if (!carried && trip.status === 'closed' && trip.at > trip.until) {
    result.push({ kind: 'delay', text: '车辆的实际回井晚于预约时段。' });
  }
  return result;
}

export function settlement(day, id) {
  const trip = selected(day.trips, id, '趟次');
  const events = day.events.filter(row => row.trip === id);
  return {
    id,
    revision: day.revision,
    shift: trip.shift ?? 1,
    currentShift: shiftOf(day),
    actualPhase: phaseNames[trip.status],
    vehicle: fleet[trip.vehicle].name,
    plot: points[trip.plot].name,
    route: trip.route.names,
    checkpoints: checkpoints(trip, events),
    amounts: measures(trip),
    findings: findings(trip, day),
    cancelled: events.find(row => row.action === 'cancel') ?? null,
  };
}
