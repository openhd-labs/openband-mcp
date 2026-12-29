import test from 'node:test';
import assert from 'node:assert/strict';
import {personalBaseline, offsetDay, dayAt} from '../shared/queries.js';

const target = '2025-01-04';
function compare(rows, date = target, days = 30) {
  return personalBaseline({
    range: (_, kind, a, b) => rows.filter(r => r.kind === kind && r.day >= a && r.day <= b)
  }, 'test', date, days);
}
const sample = (day, kind, values) => ({day, kind, values, source:'synthetic', timezone:'UTC'});
function sleep(day, start, duration = 420) {
  const end = new Date(Date.parse(start) + duration * 60000).toISOString();
  return {...sample(day,'sleep'), start, end, asleep_minutes:duration};
}

test('main sleep excludes naps and compares clock times across midnight', () => {
  const main = sleep(target,'2025-01-04T00:30:00Z');
  main.stages = [{stage:'deep',start:main.start,end:'2025-01-04T01:30:00Z'},
    {stage:'light',start:'2025-01-04T01:30:00Z',end:main.end}];
  const {metrics:m} = compare([sleep('2025-01-02','2025-01-01T23:50:00Z'),
    sleep('2025-01-03','2025-01-03T00:10:00Z'), main, sleep(target,'2025-01-04T12:00:00Z',45)]);
  assert.equal(m.bedtime.baseline_median,'00:00');
  assert.equal(m.bedtime.delta_from_median,30);
  assert.equal(m.wake_time.baseline_median,'07:00');
  assert.equal(m.deep_sleep_minutes.target_value,60);
  assert.equal(m.deep_sleep_minutes.baseline_median,null);
  assert.equal(m.sleep_asleep_minutes.baseline_observed_days,2);
});

test('daily weighting, matching sleep coverage and missing targets', () => {
  const rows = [sleep('2025-01-02','2025-01-02T01:00:00Z'),
    sample('2025-01-02','hrv',{sdk_hrv:[40]}), sample('2025-01-03','hrv',{sdk_hrv:[70]}),
    sample(target,'hrv',{sdk_hrv:[80]}), sample('2025-01-02','spo2',{percent:[0,101,94]}),
    sample('2025-01-03','spo2',{percent:[98,98,98]}), sample(target,'activity',{steps:[0]})];
  const {metrics:m} = compare(rows);
  assert.equal(m.sdk_hrv.baseline_median,70);
  assert.equal(m.spo2_percent.baseline_median,96);
  assert.equal(m.spo2_percent.target_value,null);
  assert.equal(m.steps.target_value,0);
  assert.equal(compare(rows,offsetDay(target,1)).data_status,'baseline_only');
  assert.equal(compare([]).data_status,'missing_for_requested_range');
});

test('each metric counts only observed days and suppresses partial step comparisons', () => {
  const today = dayAt(new Date(),'UTC');
  const rows = Array.from({length:31},(_,i) => sample(offsetDay(today,-i),'activity',{steps:[100,200]}));
  for (const [n,level] of [[6,'collecting'],[7,'preliminary'],[14,'usable'],[30,'established']]) {
    const {metrics:m} = compare(rows,today,n);
    assert.equal(m.steps.maturity,level);
    assert.equal(m.steps.baseline_observed_days,n);
    assert.equal(m.steps.baseline_median,300);
    assert.equal(m.steps.status,'partial_day');
    assert.equal(m.steps.delta_from_median,null);
    assert.equal(m.bedtime.maturity,'collecting');
  }
});
