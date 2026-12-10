import { plots, station } from '../watershed/terrain.js';
import { ensure } from './input.js';

export const continuing = new Set(['reserved', 'loaded', 'delivered']);
export const phaseNames = {
  reserved: '已预约', loaded: '已取水', delivered: '已送达', closed: '已回井', cancelled: '已撤回',
  released: '已释放',
};
export const actionNames = {
  reserve: '预约补水', cancel: '撤回预约', draw: '井口取水', deliver: '地块实送', settle: '车辆回井',
  release: '班末释放', handover: '在途交接', inventory: '开班盘点',
};

export function shiftOf(day) {
  return day.shift ?? 1;
}

export function totals(day) {
  const shift = shiftOf(day);
  let reserved = 0;
  let onTruck = 0;
  let carried = 0;
  let delivered = 0;
  let deliveredOwn = 0;
  let lost = 0;
  const area = Object.fromEntries(plots.map(row => [row.id, { promised: 0, delivered: 0 }]));
  for (const trip of Object.values(day.trips)) {
    const row = area[trip.plot];
    if ((trip.shift ?? 1) === shift) {
      if (trip.status === 'reserved') {
        reserved += trip.liters;
        row.promised += trip.liters;
      }
      if (trip.status === 'loaded') row.promised += trip.liters;
      if (trip.status === 'loaded' || trip.status === 'delivered') onTruck += trip.cargo;
      deliveredOwn += trip.actual;
      lost += trip.loss;
    } else if (trip.status === 'loaded' || trip.status === 'delivered') {
      carried += trip.cargo;
    }
    if ((trip.actualShift ?? trip.shift ?? 1) === shift) {
      row.delivered += trip.actual;
      delivered += trip.actual;
    }
  }
  const book = day.shifts?.[shift];
  const startWater = book?.startWater ?? station.water;
  const regained = book?.regained ?? 0;
  return {
    stock: day.stock, usable: day.stock - reserved, reserved, onTruck, carried, regained, startWater,
    delivered, lost, ledgerWater: day.stock + onTruck + deliveredOwn + lost,
    expected: startWater + regained, byPlot: area,
  };
}

export function verifyAmounts(day) {
  const summary = totals(day);
  ensure(summary.usable >= 0, 'stock', '井水不足以履行已有预约', 409);
  if (summary.ledgerWater !== summary.expected) throw new Error('井水、在途、实送与损耗不守恒');
  for (const plot of plots) {
    const row = summary.byPlot[plot.id];
    if (row.promised < 0 || row.delivered < 0 || row.promised + row.delivered > plot.target) {
      throw new Error('地块实送和承诺超出本日需水');
    }
  }
  return summary;
}

export function shortfall(plot, project) {
  const row = project.byPlot[plot.id];
  return { ...row, open: plot.target - row.promised - row.delivered };
}
