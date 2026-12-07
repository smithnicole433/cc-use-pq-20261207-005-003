import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

// 转诊接续演示：实验室 -> 旧院（首份报告，回执在途）；患者改去新院后，
// 实验室按经确认的新转诊许可 + 签名接续证明交付迁转后补充报告。
// 顺序刻意为：先办完新院全部收取与回执，再补登旧院迟到回执。
const LAB = 'pq-lab';
const OLD = 'pq-hospital-old';
const NEXT = 'pq-hospital-new';
const OLD_TOKEN = 'pq-case-token-old';
const NEW_TOKEN = 'pq-case-token-new';
const OLD_REF = 'pq-referral-old';
const NEW_REF = 'pq-referral-new';
const SOURCE_REPORT = 'pq-source-report';
const SUPPLEMENT_REPORT = 'pq-supplement-report';
const CONT = 'pq-continuation-001';
const GRANT_OLD = 'pq-grant-old';
const GRANT_NEW = 'pq-grant-new';
const OLD_BODY = '旧院首份正文标记 PQ-OLD-BODY-ONLY';

const directory = mkdtempSync(join(tmpdir(), 'clinical-continuation-demo-'));
const identities = {
  lab: newIdentity(LAB),
  old: newIdentity(OLD),
  next: newIdentity(NEXT),
};
let clock = 1_800_000_000_000;
const advance = (ms = 1000) => { clock += ms; };
const open = (name) => new ExchangeDesk(join(directory, name + '.sqlite'), identities[name], { clock: () => clock });
const steps = [];
const record = (step, detail) => {
  steps.push({ step, time: clock, ...detail });
};

const lab = open('lab');
const oldHospital = open('old');
const newHospital = open('next');

try {
  lab.connect(oldHospital.card());
  oldHospital.connect(lab.card());
  lab.connect(newHospital.card());
  newHospital.connect(lab.card());
  record('cards-registered', { peers: lab.peers().map((p) => p.institution) });

  // 旧路线：首份报告已签发并送达旧院，旧院已收取，回执尚未送回实验室。
  const oldWindow = { starts: clock - 10_000, ends: clock + 600_000, allowance: 2 };
  lab.grant({ id: GRANT_OLD, direction: 'out', peer: OLD, referral: OLD_REF, subject: OLD_TOKEN,
    purpose: 'consultation', ...oldWindow });
  oldHospital.grant({ id: GRANT_OLD, direction: 'in', peer: LAB, referral: OLD_REF, subject: OLD_TOKEN,
    purpose: 'consultation', ...oldWindow });
  const first = lab.issue({
    report: SOURCE_REPORT, referral: OLD_REF, subject: OLD_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: `旧院首份报告：${OLD_BODY}`, note: '合成示例' },
  });
  const oldPrepared = lab.prepare({ grantId: GRANT_OLD, report: SOURCE_REPORT, version: 1, ttlMs: 60_000 });
  const oldPacket = lab.offer({ message: oldPrepared.message }).packet;
  const oldReceived = oldHospital.receive(oldPacket);
  assert.equal(oldReceived.outcome, 'APPLIED');
  const oldReceiptInTransit = oldReceived.receipt;
  record('old-hospital-applied-first-report', {
    report: SOURCE_REPORT, version: 1, receipt: oldReceived.receipt.body.outcome,
    labStateBeforeAck: lab.outgoingDetail({ message: oldPrepared.message }).state,
  });

  // 转诊确认：新路线许可（新院自己的病例令牌）与两侧一致的接续登记。
  const newWindow = { starts: clock - 10_000, ends: clock + 600_000, allowance: 4 };
  lab.grant({ id: GRANT_NEW, direction: 'out', peer: NEXT, referral: NEW_REF, subject: NEW_TOKEN,
    purpose: 'continuity', ...newWindow });
  newHospital.grant({ id: GRANT_NEW, direction: 'in', peer: LAB, referral: NEW_REF, subject: NEW_TOKEN,
    purpose: 'continuity', ...newWindow });
  const continuation = {
    id: CONT,
    grantId: GRANT_NEW,
    referral: NEW_REF,
    subject: NEW_TOKEN,
    purpose: 'continuity',
    sourcePeer: OLD,
    sourceReferral: OLD_REF,
    sourceReport: SOURCE_REPORT,
    cutoffVersion: 1,
    targetReport: SUPPLEMENT_REPORT,
    starts: clock - 10_000,
    ends: clock + 300_000,
  };
  lab.registerContinuation({ ...continuation, direction: 'out', peer: NEXT });
  newHospital.registerContinuation({ ...continuation, direction: 'in', peer: LAB });
  const certificate = lab.issueContinuation({ id: CONT }).cert;
  record('continuation-registered-and-certified', {
    continuation: CONT,
    excluded: certificate.body.excluded,
    certificateSignatureBytes: certificate.signature.length,
  });

  // 迁转后签发的补充报告：新路线下的新签发记录，旧记录保持不变。
  const supplementOne = lab.issue({
    report: SUPPLEMENT_REPORT, referral: NEW_REF, subject: NEW_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '迁转后补充一：新院会诊所需关键结论（合成）' },
  });
  const supplementTwo = lab.issue({
    report: SUPPLEMENT_REPORT, referral: NEW_REF, subject: NEW_TOKEN, expectedVersion: 1,
    content: { kind: 'synthetic-lab-summary', summary: '迁转后补充二：会诊当日更新（合成）' },
  });
  record('supplements-issued-after-transfer', { versions: [supplementOne.version, supplementTwo.version] });

  // 新院先办理：两份补充 + 接续证明随件到达，直接采用并签发正式回执，不等待旧院。
  const prepOne = lab.prepare({ grantId: GRANT_NEW, report: SUPPLEMENT_REPORT, version: 1,
    ttlMs: 60_000, continuation: CONT });
  const packetOne = lab.offer({ message: prepOne.message }).packet;
  const prepTwo = lab.prepare({ grantId: GRANT_NEW, report: SUPPLEMENT_REPORT, version: 2,
    ttlMs: 60_000, continuation: CONT });
  const packetTwo = lab.offer({ message: prepTwo.message }).packet;

  const newReceivedOne = newHospital.receive(packetOne);
  assert.equal(newReceivedOne.outcome, 'APPLIED');
  const newReceiptOne = newReceivedOne.receipt;
  const newReceivedTwo = newHospital.receive(packetTwo);
  assert.equal(newReceivedTwo.outcome, 'APPLIED');
  const newReceiptTwo = newReceivedTwo.receipt;
  record('new-hospital-applied-supplements-before-old-receipt', {
    outcomes: [newReceivedOne.outcome, newReceivedTwo.outcome],
    currentVersion: newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }).version,
    excludedVisible: newHospital.continuationDetail({ id: CONT, direction: 'in' }).certificate.body.excluded,
  });

  // 隐私边界：新院账本文件与全部查询输出中不得出现旧院病例令牌或旧正文。
  const privacyHits = [];
  for (const suffix of ['.sqlite', '.sqlite-wal', '.sqlite-shm']) {
    const path = join(directory, 'next' + suffix);
    if (existsSync(path)) {
      const bytes = readFileSync(path);
      if (bytes.includes(Buffer.from(OLD_TOKEN))) privacyHits.push('old-token:' + suffix);
      if (bytes.includes(Buffer.from(OLD_BODY))) privacyHits.push('old-body:' + suffix);
    }
  }
  const newApiDump = JSON.stringify({
    report: newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }),
    timeline: newHospital.timeline({ referral: NEW_REF, peer: LAB }),
    detail: newHospital.continuationDetail({ id: CONT, direction: 'in' }),
    referrals: newHospital.referral({ referral: NEW_REF, peer: LAB }),
  });
  if (newApiDump.includes(OLD_TOKEN)) privacyHits.push('old-token:api');
  if (newApiDump.includes(OLD_BODY)) privacyHits.push('old-body:api');
  assert.deepEqual(privacyHits, []);
  record('new-hospital-privacy-boundary-checked', { leaks: privacyHits });

  // 实验室先登记新院回执。
  const ackNewOne = lab.acknowledge(newReceiptOne);
  const ackNewTwo = lab.acknowledge(newReceiptTwo);
  assert.equal(ackNewOne.state, 'DELIVERED');
  assert.equal(ackNewTwo.state, 'DELIVERED');
  record('lab-acked-new-hospital-receipts', { states: [ackNewOne.state, ackNewTwo.state] });

  // 最后补旧院在途回执（模拟送达延迟），旧回执只影响旧院那条送件。
  advance(5000);
  const ackOld = lab.acknowledge(oldReceiptInTransit);
  assert.equal(ackOld.state, 'DELIVERED');
  record('lab-late-acknowledged-old-hospital-receipt', { state: ackOld.state });

  // 迟到旧回执之后，新院已采用报告保持不变；旧院仍只有首份报告。
  assert.equal(newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }).version, 2);
  assert.throws(() => oldHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }), { code: 'UNKNOWN_REPORT' });
  assert.throws(() => oldHospital.receive(packetOne), { code: 'ROUTE' });
  record('independent-reconciliation-after-late-old-receipt', {
    newCurrentVersion: newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }).version,
    oldReceivedVersions: oldHospital.timeline({ referral: OLD_REF, peer: LAB }).map((e) => e.version),
  });

  const result = {
    scenario: '转诊接续：先新院后旧院回执',
    directory,
    order: steps.map((s) => s.step),
    steps,
    newHospital: {
      token: NEW_TOKEN,
      appliedVersions: newHospital.timeline({ referral: NEW_REF, peer: LAB }).map((e) => e.version),
      continuation: newHospital.continuationDetail({ id: CONT, direction: 'in' }),
      privacyLeaks: privacyHits,
      verify: newHospital.verify(),
    },
    oldHospital: {
      token: OLD_TOKEN,
      appliedVersions: oldHospital.timeline({ referral: OLD_REF, peer: LAB }).map((e) => e.version),
      verify: oldHospital.verify(),
    },
    lab: {
      deliveredToOld: lab.outgoing({ peer: OLD }).map((e) => ({ report: e.report, version: e.version, state: e.state })),
      deliveredToNew: lab.outgoing({ peer: NEXT }).map((e) => ({ report: e.report, version: e.version, state: e.state })),
      grants: lab.grants().map((g) => ({ id: g.id, direction: g.direction, peer: g.peer, used: g.used, allowance: g.allowance })),
      verify: lab.verify(),
    },
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  lab.close();
  oldHospital.close();
  newHospital.close();
  rmSync(directory, { recursive: true, force: true });
}
