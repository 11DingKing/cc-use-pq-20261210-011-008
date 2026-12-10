import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { freshDay, record } from '../dispatch/shift.js';
import { totals, verifyAmounts } from '../dispatch/quantities.js';
import { allocation } from '../dispatch/candidates.js';
import { deskSnapshot, evidenceCsv, historyPage, vehicleSnapshot } from '../dispatch/readout.js';
import { settlement } from '../dispatch/settlement.js';
import { register } from '../dispatch/register.js';

const reserve = { action:'reserve', plot:'N1', vehicle:'V1', slot:0, liters:200, note:'保留首趟' };
const act = (day, action, fields = {}) => record(day, {
  revision: day.revision, action, id:'T0001', note:'当班办理', ...fields,
}).day;
const book = (day = freshDay(), fields = {}) => record(day, {
  revision:day.revision, ...reserve, ...fields,
}).day;

test('预约、取水、部分实送、回井各自守恒并分开承诺和实物', () => {
  const empty = freshDay();
  const plan = book(empty);
  assert.equal(plan.revision, 1);
  assert.equal(plan.trips.T0001.liters, 200);
  assert.equal(plan.trips.T0001.until, 80);
  assert.equal(plan.trips.T0001.status, 'reserved');
  assert.equal(totals(empty).usable, 1320);
  assert.equal(totals(plan).stock, 1320);
  assert.equal(totals(plan).usable, 1120);
  assert.deepEqual(totals(plan).byPlot.N1, { delivered:0, promised:200 });
  const full = act(plan, 'draw', { at:3 });
  assert.equal(full.trips.T0001.drawnAt, 3);
  assert.equal(totals(full).stock, 1120);
  assert.equal(totals(full).reserved, 0);
  assert.equal(totals(full).onTruck, 200);
  assert.deepEqual(totals(full).byPlot.N1, { delivered:0, promised:200 });
  const delivered = act(full, 'deliver', { at:45, actual:160 });
  assert.equal(delivered.trips.T0001.deliveredAt, 45);
  assert.deepEqual(totals(delivered).byPlot.N1, { delivered:160, promised:0 });
  assert.equal(totals(delivered).onTruck, 40);
  assert.equal(deskSnapshot(delivered).plots[0].open, 300);
  assert.equal(totals(delivered).lost, 0);
  const end = act(delivered, 'settle', { at:75, back:35 });
  assert.equal(end.now, 75);
  assert.equal(end.events.length, 4);
  assert.equal(end.trips.T0001.returned, 35);
  assert.equal(end.trips.T0001.loss, 5);
  assert.equal(totals(end).ledgerWater, 1320);
  assert.deepEqual(deskSnapshot(end).figures, {
    stock:1155, usable:1155, reserved:0, cargo:0, delivered:160, lost:5, starting:1320,
  });
  assert.equal(vehicleSnapshot(end,'V1').trip, null);
  assert.deepEqual(end.events.map(row => row.amount), [200,200,160,35]);
  assert.deepEqual(end.events.map(row => row.available), [1120,1120,1120,1155]);
  assert.ok(end.events.every(row => row.accounted === 1320));
});

test('未取水可撤回，重复授权与非法动作不消耗需求', () => {
  const start = book();
  const missing = { action:'cancel', revision:1, id:'__proto__', at:0, note:'无效请求' };
  assert.throws(() => record(start, missing), { code:'trip' });
  assert.throws(() => act(start,'deliver',{ at:80, actual:100 }), { code:'phase' });
  assert.throws(() => act(start,'__proto__',{ at:0 }), { code:'action' });
  assert.throws(() => act(start,'draw',{ at:0, note:'\t无效' }), { code:'remark' });
  assert.throws(() => act(start,'draw',{ at:8 }), { code:'slot' });
  assert.throws(() => act(start,'cancel',{ at:0, revision:0 }), { code:'stale' });
  const cancelled = act(start,'cancel',{ at:6 });
  assert.equal(cancelled.trips.T0001.status, 'cancelled');
  assert.equal(totals(cancelled).usable, 1320);
  assert.equal(totals(cancelled).reserved, 0);
  assert.equal(totals(cancelled).byPlot.N1.promised, 0);
  assert.equal(cancelled.events.at(-1).amount, 200);
  assert.throws(() => act(cancelled,'draw',{ at:6 }), { code:'phase' });
  const again = book(cancelled, { slot:6 });
  assert.equal(again.trips.T0002.status, 'reserved');
  assert.equal(again.trips.T0001.status, 'cancelled');
  const statement = settlement(again,'T0001');
  assert.equal(statement.amounts.loaded, null);
  assert.equal(statement.cancelled.at, 6);
  assert.deepEqual(statement.findings.map(row => row.kind), ['released']);
});

test('时间、水量、重复办理和拒送沿同一趟校验', () => {
  const start = book(freshDay(),{ slot:20 });
  assert.throws(() => act(start,'draw',{ at:19 }), { code:'slot' });
  const full = act(start,'draw',{ at:26 });
  assert.equal(full.now, 26);
  assert.throws(() => act(full,'cancel',{ at:27 }), { code:'phase' });
  assert.throws(() => act(full,'draw',{ at:27 }), { code:'phase' });
  assert.throws(() => act(full,'deliver',{ at:54, actual:150 }), { code:'early' });
  assert.throws(() => act(full,'deliver',{ at:55, actual:201 }), { code:'number' });
  assert.throws(() => act(full,'deliver',{ at:55, actual:0.5 }), { code:'number' });
  const refused = act(full,'deliver',{ at:55, actual:0 });
  assert.equal(refused.trips.T0001.actual, 0);
  assert.equal(totals(refused).byPlot.N1.promised, 0);
  assert.equal(totals(refused).onTruck, 200);
  assert.equal(settlement(refused,'T0001').amounts.received, 0);
  assert.equal(settlement(refused,'T0001').amounts.returned, null);
  assert.throws(() => act(refused,'deliver',{ at:72, actual:200 }), { code:'phase' });
  assert.throws(() => act(refused,'settle',{ at:83, back:200 }), { code:'early' });
  assert.throws(() => act(refused,'settle',{ at:84, back:201 }), { code:'number' });
  const returned = act(refused,'settle',{ at:84, back:200 });
  assert.equal(totals(returned).stock, 1320);
  assert.equal(totals(returned).lost, 0);
  assert.equal(totals(returned).ledgerWater, 1320);
  assert.throws(() => act(returned,'settle',{ at:90, back:200 }), { code:'phase' });
});

test('过期预约仍占水，手机优先不显示过期的后续可执行窗口', () => {
  let day = book();
  day = book(day, { slot:80, plot:'N2', liters:140 });
  day = book(day, { slot:10, plot:'N3', vehicle:'V2', liters:200 });
  day = act(day,'draw',{ id:'T0003',at:12 });
  let truck = vehicleSnapshot(day,'V1');
  assert.equal(truck.expired, 1);
  assert.equal(truck.pending, 2);
  assert.equal(truck.trip.id, 'T0002');
  assert.equal(truck.trip.actions[0].from, 80);
  assert.equal(truck.trip.actions[0].to, 86);
  assert.equal(totals(day).reserved, 340);
  const statement = settlement(day,'T0001');
  assert.equal(statement.findings[0].kind, 'window');
  assert.equal(statement.checkpoints[1].actual, null);
  day = act(day,'cancel',{ id:'T0001',at:20 });
  truck = vehicleSnapshot(day,'V1');
  assert.equal(truck.pending, 1);
  assert.equal(truck.expired, 0);
  assert.equal(truck.trip.id, 'T0002');
  assert.equal(totals(day).reserved, 140);
});

test('同车顺延预约即使到点，也必须等待上趟实物回井', () => {
  let day = book();
  day = book(day, { slot:80, plot:'N2', liters:120 });
  day = act(day,'draw',{ at:3 });
  day = act(day,'deliver',{ at:58, actual:190 });
  assert.equal(vehicleSnapshot(day,'V1').trip.id, 'T0001');
  assert.throws(() => act(day,'draw',{ id:'T0002',at:80 }), { code:'occupied' });
  const waiting = settlement(day,'T0001');
  assert.equal(waiting.findings.find(row => row.kind === 'returning').kind, 'returning');
  day = act(day,'settle',{ at:87,back:10 });
  assert.equal(day.trips.T0001.status, 'closed');
  assert.equal(vehicleSnapshot(day,'V1').trip.actions.length, 0);
  assert.throws(() => act(day,'draw',{ id:'T0002',at:87 }), { code:'slot' });
  const set = settlement(day,'T0001');
  assert.equal(set.checkpoints[3].delay, 7);
  assert.equal(set.amounts.deficit, 10);
  assert.deepEqual(set.findings.map(row => row.kind), ['short','delay']);
});

test('带版本分页和 CSV 共同引用当时的范围，且说明可安全用于表格', () => {
  let day = book();
  day = act(day,'draw',{ at:0,note:'=清点"完成' });
  day = act(day,'deliver',{ at:30,actual:200 });
  day = act(day,'settle',{ at:60,back:0 });
  day = book(day,{ slot:60,plot:'N2',liters:100 });
  const first = historyPage(day,{ version:4,cursor:0,take:2,trip:'T0001' });
  assert.equal(first.next, 2);
  assert.equal(first.version, 4);
  assert.equal(first.trip, 'T0001');
  assert.deepEqual(first.events.map(row => row.seq), [1,2]);
  const second = historyPage(day,{ version:4,cursor:first.next,take:2,trip:'T0001' });
  assert.deepEqual(second.events.map(row => row.seq), [3,4]);
  assert.equal(second.next, null);
  assert.deepEqual(historyPage(day,{ version:4,cursor:4,take:2,trip:'T0002' }).events, []);
  assert.throws(() => historyPage(day,{ version:4,cursor:5,take:2 }), { code:'number' });
  assert.throws(() => historyPage(day,{ version:6,cursor:0,take:2 }), { code:'number' });
  assert.throws(() => historyPage(day,{ version:4,cursor:0,take:51 }), { code:'number' });
  assert.throws(() => historyPage(day,{ version:4,cursor:0,take:2,trip:'T0303' }), { code:'unknown' });
  const csv = evidenceCsv(day,{ version:4,trip:'T0001' });
  assert.ok(csv.startsWith('\ufeff"证据版本","4","办理范围","T0001"'));
  assert.ok(csv.includes('"\'=清点""完成"'));
  assert.ok(csv.includes('"4","T0001"'));
  assert.ok(!csv.includes('"T0002"'));
});

test('SQLite 重启仍能返回相同办理号的旧结果，竞争后记录只追加一次', async () => {
  const dir = await mkdtemp(join(tmpdir(),'ridge-water-'));
  const path = join(dir,'water.sqlite');
  try {
    const writer = register(path);
    const competitor = register(path);
    let initial;
    try {
      const request = { ...reserve,revision:0 };
      initial = writer.write('same-op-1',request);
      assert.equal(initial.replay, false);
      assert.equal(initial.receipt.revision, 1);
      assert.throws(() => competitor.write('old-candidate-2',{ ...request,plot:'N2' }), { code:'stale' });
      assert.throws(() => competitor.write('same-op-1',{ ...request,plot:'N2' }), { code:'reuse' });
      assert.throws(() => competitor.write('?',request), { code:'request' });
      const reply = competitor.write('actual-1',{ revision:1,action:'draw',id:'T0001',at:0,note:'实井取水' });
      assert.equal(reply.receipt.status,'loaded');
      assert.equal(writer.desk().revision,2);
      assert.equal(writer.round('V1').trip.cargo,200);
      assert.equal(writer.round('V2').trip,null);
    } finally {
      writer.close();
      competitor.close();
    }
    const reopened = register(path);
    try {
      const replay = reopened.write('same-op-1',{ revision:0,...reserve });
      assert.equal(replay.replay,true);
      assert.deepEqual(replay.receipt,initial.receipt);
      assert.equal(reopened.history({ cursor:0,take:20 }).events.length,2);
      assert.equal(reopened.history({ cursor:0,take:20 }).events[1].note,'实井取水');
      assert.equal(reopened.desk().figures.stock,1120);
    } finally { reopened.close(); }
  } finally { await rm(dir,{ recursive:true,force:true }); }
});

test('守恒校验会揭示独立修改井水而未记录任何交收', () => {
  const day = freshDay();
  day.stock--;
  assert.throws(() => verifyAmounts(day), /不守恒/);
  const plan = book();
  plan.trips.T0001.liters = 1400;
  assert.throws(() => verifyAmounts(plan), { code:'stock' });
});

const handover = (day, fields = {}) => record(day, {
  revision: day.revision, action: 'handover', at: 100, stock: 1400, relief: '李井长',
  note: '夜班收工交接', trucks: [{ id: 'T0001', cargo: 40 }], ...fields,
}).day;

test('跨日交接确认在途车、接办人和实带水量，新班盘点不含车上水', () => {
  let day = book();
  day = act(day, 'draw', { at: 3 });
  day = act(day, 'deliver', { at: 45, actual: 160 });
  day = book(day, { slot: 60, plot: 'N2', vehicle: 'V2', liters: 140 });
  day = book(day, { slot: 90, plot: 'N3', vehicle: 'V3', liters: 80 });
  day = act(day, 'draw', { id: 'T0003', at: 90 });
  day = act(day, 'deliver', { id: 'T0003', at: 124, actual: 80 });
  day = act(day, 'settle', { id: 'T0003', at: 150, back: 0 });
  const closedBefore = day.events.filter(row => row.trip === 'T0003').length;
  const close = fields => handover(day, { at: 160, ...fields });

  assert.throws(() => close({ trucks: [{ id: 'T0001', cargo: 39 }] }), { code:'carry' });
  assert.throws(() => close({ trucks: [] }), { code:'carry' });
  assert.throws(() => close({ trucks: [{ id: 'T0001', cargo: 40 }, { id: 'T0001', cargo: 40 }] }), { code:'carry' });
  assert.throws(() => close({ trucks: [{ id: 'T0003', cargo: 0 }, { id: 'T0001', cargo: 40 }] }), { code:'carry' });
  assert.throws(() => close({ relief: '  ' }), { code:'relief' });
  assert.throws(() => close({ revision: 0 }), { code:'stale' });

  const next = close({});
  assert.equal(next.shift, 2);
  assert.equal(next.now, 0);
  assert.equal(next.stock, 1400);
  assert.equal(next.trips.T0001.status, 'delivered');
  assert.equal(next.trips.T0001.cargo, 40);
  assert.equal(next.trips.T0001.carriedAt, 160);
  assert.equal(next.trips.T0001.notBefore, 0);
  assert.equal(next.trips.T0002.status, 'released');
  assert.equal(next.trips.T0003.status, 'closed');
  assert.equal(next.trips.T0003.returned, 0);
  assert.equal(next.events.filter(row => row.trip === 'T0003').length, closedBefore);
  const summary = totals(next);
  assert.equal(summary.usable, 1400);
  assert.equal(summary.carried, 40);
  assert.equal(summary.onTruck, 0);
  assert.equal(summary.reserved, 0);
  assert.equal(summary.ledgerWater, 1400);
  const handoverEvent = next.events.find(row => row.action === 'handover');
  assert.equal(handoverEvent.shift, 1);
  assert.equal(handoverEvent.toShift, 2);
  assert.equal(handoverEvent.relief, '李井长');
  assert.equal(handoverEvent.amount, 40);
  assert.equal(handoverEvent.inTransit, 40);
  const inventory = next.events.at(-1);
  assert.equal(inventory.action, 'inventory');
  assert.equal(inventory.shift, 2);
  assert.equal(inventory.fromShift, 1);
  assert.equal(inventory.amount, 1400);
  const release = next.events.find(row => row.action === 'release');
  assert.equal(release.trip, 'T0002');
  assert.equal(release.amount, 140);

  const truck = vehicleSnapshot(next, 'V1');
  assert.equal(truck.shift, 2);
  assert.equal(truck.trip.id, 'T0001');
  assert.equal(truck.trip.shift, 1);
  assert.equal(truck.trip.actions[0].id, 'settle');
  assert.equal(truck.trip.actions[0].from, 0);
  assert.equal(quote2(next, 'N3', 'V1').reason, 'out');
  assert.equal(quote2(next, 'N3', 'V2').reason, null);
  const desk = deskSnapshot(next);
  assert.equal(desk.shift, 2);
  assert.equal(desk.relief, '李井长');
  assert.equal(desk.carried, 40);
  assert.equal(desk.startWater, 1400);
  assert.deepEqual(desk.trips.map(row => row.id), ['T0001']);
  const pending = settlement(next, 'T0001');
  assert.equal(pending.findings[0].kind, 'carried');
  assert.match(pending.findings[0].text, /暂不结清/);
  assert.equal(pending.checkpoints.length, 5);
  assert.equal(pending.checkpoints[3].action, 'handover');
  assert.equal(pending.checkpoints[3].relief, '李井长');
  assert.equal(pending.checkpoints[3].shift, 1);
});

function quote2(day, plot, vehicle) {
  return allocation(day, 0).choices.find(row => row.plot === plot && row.vehicle === vehicle);
}

test('在途车新班回井后分列前班水去处与本班新增，已回井趟次不再归还', () => {
  let day = book();
  day = act(day, 'draw', { at: 3 });
  day = act(day, 'deliver', { at: 45, actual: 160 });
  day = handover(day, { at: 60 });
  assert.equal(day.trips.T0001.notBefore, 14);
  assert.throws(() => act(day, 'settle', { at: 13, back: 35 }), { code:'early' });
  day = act(day, 'settle', { at: 14, back: 35 });
  assert.equal(day.trips.T0001.status, 'closed');
  assert.equal(day.trips.T0001.loss, 5);
  const summary = totals(day);
  assert.equal(summary.stock, 1435);
  assert.equal(summary.regained, 35);
  assert.equal(summary.carried, 0);
  assert.equal(summary.lost, 0);
  assert.equal(summary.ledgerWater, 1435);
  assert.throws(() => act(day, 'settle', { at: 20, back: 0 }), { code:'phase' });
  const desk = deskSnapshot(day);
  assert.equal(desk.regained, 35);
  assert.equal(desk.figures.stock, 1435);
  const set = settlement(day, 'T0001');
  const carried = set.findings.find(row => row.kind === 'carried');
  assert.match(carried.text, /35 升列入本班可用/);
  assert.match(carried.text, /5 升.*损耗/);
  assert.equal(set.checkpoints.at(-1).action, 'settle');
  assert.equal(set.checkpoints.at(-1).shift, 2);
  const again = handover(day, { at: 30, stock: 1500, relief: '王井长', trucks: [] });
  assert.equal(again.shift, 3);
  assert.equal(again.trips.T0001.status, 'closed');
  assert.equal(again.trips.T0001.returned, 35);
  assert.equal(again.events.filter(row => row.trip === 'T0001' && row.action === 'settle').length, 1);
  assert.equal(totals(again).regained, 0);
  assert.equal(totals(again).stock, 1500);
});

test('跨班证据按班次各自追查同一辆车，CSV 带班次列', () => {
  let day = book();
  day = act(day, 'draw', { at: 3 });
  day = act(day, 'deliver', { at: 45, actual: 160 });
  day = handover(day, { at: 60 });
  day = act(day, 'settle', { at: 20, back: 35 });
  const first = historyPage(day, { version: day.revision, cursor: 0, take: 20, shift: 1 });
  assert.deepEqual(first.events.map(row => row.action), ['reserve', 'draw', 'deliver', 'handover', 'inventory']);
  const second = historyPage(day, { version: day.revision, cursor: 0, take: 20, shift: 2 });
  assert.deepEqual(second.events.map(row => row.action), ['handover', 'inventory', 'settle']);
  const paged = historyPage(day, { version: day.revision, cursor: 0, take: 1, shift: 1 });
  assert.equal(paged.events.at(-1).action, 'reserve');
  const follow = historyPage(day, { version: day.revision, cursor: paged.next, take: 2, shift: 1 });
  assert.deepEqual(follow.events.map(row => row.action), ['draw', 'deliver']);
  const boundary = historyPage(day, { version: day.revision, cursor: follow.next, take: 1, shift: 1 });
  assert.deepEqual(boundary.events.map(row => row.action), ['handover', 'inventory']);
  assert.equal(boundary.next, null);
  assert.throws(() => historyPage(day, { version: day.revision, cursor: 0, take: 20, shift: 3 }), { code:'number' });
  const csv1 = evidenceCsv(day, { version: day.revision, shift: 1 });
  assert.ok(csv1.includes('"班次","1"'));
  assert.ok(csv1.includes('"在途交接"'));
  assert.ok(csv1.includes('"开班盘点"'));
  assert.ok(!csv1.includes('"车辆回井"'));
  const csv2 = evidenceCsv(day, { version: day.revision, shift: 2 });
  assert.ok(csv2.includes('"车辆回井"'));
  assert.ok(csv2.includes('"在途交接"'));
  const all = evidenceCsv(day, { version: day.revision });
  assert.ok(all.includes('"班次"'));
  assert.equal((all.match(/T0001/g) || []).length, 5);
});

test('前班未送达的车在新班先实送再回井，跨两班仍按剩余路程放行', () => {
  let day = book();
  day = act(day, 'draw', { at: 3 });
  day = handover(day, { at: 10, trucks: [{ id: 'T0001', cargo: 200 }] });
  assert.equal(day.trips.T0001.notBefore, 22);
  assert.throws(() => act(day, 'deliver', { at: 21, actual: 150 }), { code:'early' });
  day = act(day, 'deliver', { at: 22, actual: 150 });
  assert.equal(day.trips.T0001.actualShift, 2);
  assert.equal(totals(day).byPlot.N1.delivered, 150);
  assert.equal(totals(day).carried, 50);
  day = handover(day, { at: 30, stock: 1450, relief: '赵井长', trucks: [{ id: 'T0001', cargo: 50 }] });
  assert.equal(day.shift, 3);
  assert.equal(day.trips.T0001.notBefore, 21);
  day = act(day, 'settle', { at: 21, back: 45 });
  assert.equal(day.trips.T0001.loss, 5);
  assert.equal(totals(day).regained, 45);
  assert.equal(totals(day).stock, 1495);
  const set = settlement(day, 'T0001');
  assert.deepEqual(set.checkpoints.map(row => row.action), ['reserve', 'draw', 'handover', 'deliver', 'handover', 'settle']);
  assert.deepEqual(set.checkpoints.map(row => row.shift), [1, 1, 1, 2, 2, 3]);
});
