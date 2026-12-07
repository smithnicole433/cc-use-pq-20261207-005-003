import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

export const NOW = 1_800_002_000_000;

export function pair(t) {
  const directory = mkdtempSync(join(tmpdir(), 'clinical-desk-test-'));
  const lab = newIdentity('lab');
  const hospital = newIdentity('hospital');
  const unknown = newIdentity('other-hospital');
  const endpoints = { lab, hospital, unknown };
  const opened = new Set();
  let clock = NOW;
  const open = (endpoint, at = () => clock) => {
    const desk = new ExchangeDesk(join(directory, endpoint + '.sqlite'), endpoints[endpoint], { clock: at });
    opened.add(desk);
    return desk;
  };
  const close = (desk) => {
    opened.delete(desk);
    desk.close();
  };
  t.after(() => {
    for (const desk of opened) {
      desk.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    endpoints,
    lab: open('lab'),
    hospital: open('hospital'),
    open,
    close,
    now: () => clock,
    advance: (amount = 1000) => { clock += amount; },
  };
}

export function grant(overrides = {}) {
  return {
    id: 'permission',
    direction: 'out',
    peer: 'hospital',
    referral: 'referral-a',
    subject: 'case-token',
    purpose: 'consultation',
    starts: NOW - 1000,
    ends: NOW + 100_000,
    allowance: 4,
    ...overrides,
  };
}

export function connect({ lab, hospital }) {
  lab.connect(hospital.card());
  hospital.connect(lab.card());
}

export function authorized(env, overrides = {}, inboundOverrides = {}) {
  connect(env);
  env.lab.grant(grant(overrides));
  env.hospital.grant(grant({ ...overrides, direction: 'in', peer: 'lab', ...inboundOverrides }));
}

export function issue(desk, version = 0, overrides = {}) {
  return desk.issue({
    report: 'report-a',
    referral: 'referral-a',
    subject: 'case-token',
    expectedVersion: version,
    content: { kind: 'synthetic-lab-summary', summary: '合成摘要 ' + version, note: '非临床数据' },
    ...overrides,
  });
}

export function prepare(desk, version = 1, overrides = {}) {
  return desk.prepare({ grantId: 'permission', report: 'report-a', version, ttlMs: 30_000, ...overrides });
}

export function offer(desk, message) {
  return desk.offer({ message });
}

export function trio(t) {
  const directory = mkdtempSync(join(tmpdir(), 'clinical-continuation-test-'));
  const endpoints = {
    lab: newIdentity('referral-lab'),
    old: newIdentity('hospital-old'),
    next: newIdentity('hospital-new'),
    other: newIdentity('other-hospital'),
  };
  const opened = new Set();
  let clock = NOW;
  const open = (endpoint, at = () => clock) => {
    const desk = new ExchangeDesk(join(directory, endpoint + '.sqlite'), endpoints[endpoint], { clock: at });
    opened.add(desk);
    return desk;
  };
  const close = (desk) => {
    opened.delete(desk);
    desk.close();
  };
  t.after(() => {
    for (const desk of opened) {
      desk.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    endpoints,
    lab: open('lab'),
    old: open('old'),
    next: open('next'),
    open,
    close,
    now: () => clock,
    advance: (amount = 1000) => { clock += amount; },
  };
}

export const continuationInput = {
  id: 'cont-transfer-001',
  direction: 'out',
  peer: 'hospital-new',
  grantId: 'grant-new',
  referral: 'referral-transfer-new',
  subject: 'case-token-new-B',
  purpose: 'continuity',
  sourcePeer: 'hospital-old',
  sourceReferral: 'referral-transfer-old',
  sourceReport: 'source-report',
  cutoffVersion: 1,
  targetReport: 'supplement-report',
  starts: NOW - 1000,
  ends: NOW + 300_000,
};
