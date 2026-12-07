import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  hash, openEnvelope, publicCard, seal, signContinuationCertificate,
} from '../exchange/wire.js';
import { continuationInput, trio } from './fixture.js';

const LAB = 'referral-lab';
const OLD_HOSPITAL = 'hospital-old';
const NEW_HOSPITAL = 'hospital-new';
const OLD_TOKEN = 'case-token-old-A';
const NEW_TOKEN = 'case-token-new-B';
const OLD_REF = 'referral-transfer-old';
const NEW_REF = 'referral-transfer-new';
const SOURCE_REPORT = 'source-report';
const SUPPLEMENT_REPORT = 'supplement-report';
const CONT = 'cont-transfer-001';
const GRANT_OLD = 'grant-old';
const GRANT_NEW = 'grant-new';
const OLD_BODY_MARKER = 'OLD-BODY-SECRET-旧院首份正文';

function oldGrant(now) {
  return {
    id: GRANT_OLD,
    peer: OLD_HOSPITAL,
    referral: OLD_REF,
    subject: OLD_TOKEN,
    purpose: 'consultation',
    starts: now - 10_000,
    ends: now + 600_000,
    allowance: 2,
  };
}

function newGrant(now, direction) {
  return {
    id: GRANT_NEW,
    direction,
    peer: direction === 'in' ? LAB : NEW_HOSPITAL,
    referral: NEW_REF,
    subject: NEW_TOKEN,
    purpose: 'continuity',
    starts: now - 10_000,
    ends: now + 600_000,
    allowance: 4,
  };
}

function continuationOnLab() {
  return { ...continuationInput };
}

function continuationOnNew() {
  return { ...continuationInput, direction: 'in', peer: LAB };
}

function stripDigest(issued) {
  const { digest, ...report } = issued;
  return report;
}

function scanNewDatabaseFor(env, needle) {
  const bytes = Buffer.from(needle, 'utf8');
  for (const suffix of ['.sqlite', '.sqlite-wal', '.sqlite-shm']) {
    const path = join(env.directory, 'next' + suffix);
    if (existsSync(path)) {
      assert.ok(!readFileSync(path).includes(bytes), `新院账本不应出现旧病例令牌/正文：${suffix}`);
    }
  }
}

test('转诊接续完整过程：先办理新院补充与回执，再补旧院在途回执，两院独立核对', (t) => {
  const env = trio(t);
  const { lab, old: oldHospital, next: newHospital, endpoints } = env;
  const now = env.now();

  lab.connect(oldHospital.card());
  oldHospital.connect(lab.card());
  lab.connect(newHospital.card());
  newHospital.connect(lab.card());

  // 1) 旧转诊路线：实验室已签发并寄出首份报告，旧院已收取，回执尚在途中（实验室未回签）。
  lab.grant({ ...oldGrant(now), direction: 'out' });
  oldHospital.grant({ ...oldGrant(now), direction: 'in', peer: LAB });
  const first = lab.issue({
    report: SOURCE_REPORT, referral: OLD_REF, subject: OLD_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: `旧院首份报告结论 ${OLD_BODY_MARKER}`, note: '合成' },
  });
  assert.equal(first.version, 1);
  const sourceDigestV1 = first.digest;

  const oldPrepared = lab.prepare({ grantId: GRANT_OLD, report: SOURCE_REPORT, version: 1, ttlMs: 60_000 });
  const oldOffered = lab.offer({ message: oldPrepared.message });
  const oldReceived = oldHospital.receive(oldOffered.packet);
  assert.equal(oldReceived.outcome, 'APPLIED');
  assert.equal(oldReceived.reason, 'REPORT_ACCEPTED');
  const oldReceipt = oldReceived.receipt;
  assert.equal(lab.outgoingDetail({ message: oldPrepared.message }).state, 'OFFERED');
  assert.equal(lab.outgoingDetail({ message: oldPrepared.message }).receipt, null);
  assert.equal(oldHospital.report({ peer: LAB, report: SOURCE_REPORT }).version, 1);

  // 2) 患者改去新院会诊：登记经确认的新转诊许可与接续关系（两侧一致）。
  lab.grant(newGrant(now, 'out'));
  newHospital.grant(newGrant(now, 'in'));
  const contLab = lab.registerContinuation(continuationOnLab());
  assert.equal(contLab.id, CONT);
  assert.equal(contLab.certificate, false);
  const contNew = newHospital.registerContinuation(continuationOnNew());
  assert.equal(contNew.direction, 'in');
  assert.deepEqual(lab.registerContinuation(continuationOnLab()), contLab);
  assert.throws(() => lab.registerContinuation({ ...continuationOnLab(), cutoffVersion: 2 }),
    { code: 'CONTINUATION_CONFLICT' });

  // 3) 实验室签发接续证明：只含早期材料摘要清单，不含旧院病例令牌或首版正文。
  const certResult = lab.issueContinuation({ id: CONT });
  const cert = certResult.cert;
  assert.equal(cert.protocol, 'referral-continuation/1');
  assert.equal(cert.body.issuer, LAB);
  assert.equal(cert.body.target.peer, NEW_HOSPITAL);
  assert.equal(cert.body.target.referral, NEW_REF);
  assert.equal(cert.body.target.subject, NEW_TOKEN);
  assert.equal(cert.body.target.grantId, GRANT_NEW);
  assert.equal(cert.body.source.peer, OLD_HOSPITAL);
  assert.equal(cert.body.source.referral, OLD_REF);
  assert.deepEqual(cert.body.excluded, [{
    report: SOURCE_REPORT, version: 1, digest: sourceDigestV1, signedAt: first.signedAt,
  }]);
  assert.ok(!JSON.stringify(cert).includes(OLD_TOKEN));
  assert.ok(!JSON.stringify(cert).includes(OLD_BODY_MARKER));
  assert.deepEqual(lab.issueContinuation({ id: CONT }).cert, cert);

  // 4) 迁转后签发的补充报告是新路线下的新签发记录；旧签发记录原样保留、未改名未重签。
  const supplementOne = lab.issue({
    report: SUPPLEMENT_REPORT, referral: NEW_REF, subject: NEW_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '迁转后补充结论一：新院会诊即刻需要的资料 SUPP-ONE', note: '合成' },
  });
  const supplementTwo = lab.issue({
    report: SUPPLEMENT_REPORT, referral: NEW_REF, subject: NEW_TOKEN, expectedVersion: 1,
    content: { kind: 'synthetic-lab-summary', summary: '迁转后补充结论二：会诊当日更新 SUPP-TWO', note: '合成' },
  });
  const oldTimeline = lab.timeline({ referral: OLD_REF });
  assert.deepEqual(oldTimeline.map((entry) => entry.version), [1]);
  assert.equal(oldTimeline[0].digest, sourceDigestV1);
  assert.equal(oldTimeline[0].subject, OLD_TOKEN);

  // 5) 实验室按新许可 + 接续证明准备并取出两份补充密封件。
  const prepOne = lab.prepare({
    grantId: GRANT_NEW, report: SUPPLEMENT_REPORT, version: 1, ttlMs: 60_000, continuation: CONT,
  });
  const offeredOne = lab.offer({ message: prepOne.message });
  const prepTwo = lab.prepare({
    grantId: GRANT_NEW, report: SUPPLEMENT_REPORT, version: 2, ttlMs: 60_000, continuation: CONT,
  });
  const offeredTwo = lab.offer({ message: prepTwo.message });
  const packetOne = offeredOne.packet;
  const packetTwo = offeredTwo.packet;
  assert.ok(!JSON.stringify(packetOne).includes(OLD_TOKEN));
  assert.ok(!JSON.stringify(packetOne).includes(OLD_BODY_MARKER));
  const openedOne = openEnvelope(packetOne, endpoints.next, lab.card());
  assert.equal(openedOne.continuation.body.continuation, CONT);
  assert.equal(openedOne.report.report, SUPPLEMENT_REPORT);
  assert.equal(openedOne.report.subject, NEW_TOKEN);
  assert.ok(!JSON.stringify(openedOne).includes(OLD_TOKEN));

  // 6) 新院不依赖旧院回签，直接按接续办理两份补充并签发正式回执。
  const receivedOne = newHospital.receive(packetOne);
  assert.equal(receivedOne.outcome, 'APPLIED');
  assert.equal(receivedOne.reason, 'REPORT_ACCEPTED');
  const receiptNewOne = receivedOne.receipt;
  const receivedTwo = newHospital.receive(packetTwo);
  assert.equal(receivedTwo.outcome, 'APPLIED');
  const receiptNewTwo = receivedTwo.receipt;

  const current = newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT });
  assert.equal(current.version, 2);
  assert.equal(current.subject, NEW_TOKEN);
  assert.ok(current.content.summary.includes('SUPP-TWO'));
  const versionOne = newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT, version: 1 });
  assert.ok(versionOne.content.summary.includes('SUPP-ONE'));
  assert.deepEqual(newHospital.timeline({ referral: NEW_REF, peer: LAB }).map((e) => e.version), [1, 2]);
  const newView = newHospital.referral({ referral: NEW_REF, peer: LAB });
  assert.deepEqual(newView.current.map((e) => e.version), [2]);
  assert.equal(newView.permits.find((g) => g.id === GRANT_NEW).used, 2);
  assert.throws(() => newHospital.report({ peer: LAB, report: SOURCE_REPORT }), { code: 'UNKNOWN_REPORT' });

  // 新院可查接续证明与未授权早期材料清单，且其全部接口输出不含旧令牌/旧正文。
  const detail = newHospital.continuationDetail({ id: CONT, direction: 'in' });
  assert.equal(detail.certificate.protocol, 'referral-continuation/1');
  assert.equal(hash(detail.certificate), detail.certificateHash);
  assert.deepEqual(detail.certificate.body.excluded.map((i) => i.version), [1]);
  assert.equal(detail.certificate.body.excluded[0].digest, sourceDigestV1);
  assert.deepEqual(detail.received.map((r) => r.version), [1, 2]);
  const apiDump = JSON.stringify({
    current, versionOne,
    timeline: newHospital.timeline({ referral: NEW_REF, peer: LAB }),
    referral: newView,
    continuations: newHospital.continuations(),
    detail,
    incoming: newHospital.incoming({ limit: 50 }),
    grants: newHospital.grants(),
    audit: newHospital.audit({ limit: 500 }),
  });
  assert.ok(!apiDump.includes(OLD_TOKEN));
  assert.ok(!apiDump.includes(OLD_BODY_MARKER));
  scanNewDatabaseFor(env, OLD_TOKEN);
  scanNewDatabaseFor(env, OLD_BODY_MARKER);

  // 重开新院账本后接续资料与证明仍在，重复来件返回同一回执。
  env.close(newHospital);
  const restartedNew = env.open('next');
  assert.equal(restartedNew.report({ peer: LAB, report: SUPPLEMENT_REPORT }).version, 2);
  assert.equal(restartedNew.continuationDetail({ id: CONT, direction: 'in' }).certificate.body.continuation, CONT);
  assert.deepEqual(restartedNew.receive(packetOne).receipt, receiptNewOne);
  assert.equal(restartedNew.verify().receive.applied, 2);
  assert.equal(restartedNew.verify().continuations.registered, 1);
  assert.equal(restartedNew.verify().continuations.certificates, 1);

  // 7) 先办理新院回执：实验室此时才登记新院的两份正式回执。
  assert.equal(lab.acknowledge(receiptNewOne).state, 'DELIVERED');
  assert.equal(lab.acknowledge(receiptNewTwo).state, 'DELIVERED');
  assert.equal(lab.outgoingDetail({ message: prepOne.message }).state, 'DELIVERED');
  assert.deepEqual(lab.outgoing({ peer: NEW_HOSPITAL }).map((e) => e.version).sort(), [1, 2]);
  assert.deepEqual(lab.outgoing({ peer: NEW_HOSPITAL }).map((e) => e.state), ['DELIVERED', 'DELIVERED']);
  const oldOutgoingBefore = lab.outgoing({ peer: OLD_HOSPITAL });
  assert.equal(oldOutgoingBefore.length, 1);
  assert.equal(oldOutgoingBefore[0].state, 'OFFERED');

  // 8) 再补旧院在途回执；迟到的旧回执只更新旧院那条送件。
  env.advance(5000);
  const oldAck = lab.acknowledge(oldReceipt);
  assert.equal(oldAck.state, 'DELIVERED');
  assert.equal(lab.acknowledge(oldReceipt).state, 'DELIVERED');
  const oldDetail = lab.outgoingDetail({ message: oldPrepared.message });
  assert.equal(oldDetail.state, 'DELIVERED');
  assert.equal(oldDetail.receipt.body.outcome, 'APPLIED');

  // 旧院重复来件与迟到回执不改变新院已采用的补充报告。
  assert.deepEqual(oldHospital.receive(oldOffered.packet).receipt, oldReceipt);
  assert.equal(restartedNew.report({ peer: LAB, report: SUPPLEMENT_REPORT }).version, 2);
  assert.deepEqual(
    restartedNew.timeline({ referral: NEW_REF, peer: LAB }).map((e) => e.version), [1, 2]);
  assert.throws(() => oldHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }), { code: 'UNKNOWN_REPORT' });
  assert.deepEqual(oldHospital.timeline({ referral: NEW_REF, peer: LAB }), []);
  assert.equal(oldHospital.incoming().length, 1);

  // 路由与许可隔离：寄给新院的密封件旧院无法打开；旧许可不能准备新路线补充。
  assert.throws(() => oldHospital.receive(packetOne), { code: 'ROUTE' });
  assert.throws(() => lab.prepare({
    grantId: GRANT_OLD, report: SUPPLEMENT_REPORT, version: 1, ttlMs: 1000, continuation: CONT,
  }), { code: 'GRANT_SCOPE' });

  // 9) 三个账本独立完整性核对，两院收取与回执计数各自一致。
  const labVerify = lab.verify();
  assert.equal(labVerify.send.outgoing, 3);
  assert.equal(labVerify.send.delivered, 3);
  assert.equal(labVerify.continuations.registered, 1);
  assert.equal(labVerify.continuations.certificates, 1);
  const oldVerify = oldHospital.verify();
  assert.equal(oldVerify.receive.applied, 1);
  assert.equal(oldVerify.continuations.registered, 0);
  assert.equal(oldVerify.audit.events > 0, true);
  assert.equal(restartedNew.verify().receive.applied, 2);
  assert.equal(lab.grants({ peer: OLD_HOSPITAL }).find((g) => g.id === GRANT_OLD).used, 1);
  assert.equal(lab.grants({ peer: NEW_HOSPITAL }).find((g) => g.id === GRANT_NEW).used, 2);
  assert.equal(restartedNew.grants().find((g) => g.id === GRANT_NEW).used, 2);
  assert.equal(oldHospital.grants().find((g) => g.id === GRANT_OLD).used, 1);
});

test('新院许可尚未登记时接续报文暂存，补齐许可和登记后重审采用', (t) => {
  const env = trio(t);
  const { lab, next: newHospital } = env;
  const now = env.now();
  lab.connect(newHospital.card());
  newHospital.connect(lab.card());
  lab.connect(env.old.card());
  lab.grant({ ...oldGrant(now), direction: 'out' });
  lab.issue({
    report: SOURCE_REPORT, referral: OLD_REF, subject: OLD_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '旧院首份报告 SUPP-GRANT 前置' },
  });
  lab.grant(newGrant(now, 'out'));
  lab.registerContinuation(continuationOnLab());
  const cert = lab.issueContinuation({ id: CONT }).cert;
  lab.issue({
    report: SUPPLEMENT_REPORT, referral: NEW_REF, subject: NEW_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '许可补齐后才能办理的补充 SUPP-GRANT' },
  });
  const prepared = lab.prepare({
    grantId: GRANT_NEW, report: SUPPLEMENT_REPORT, version: 1, ttlMs: 60_000, continuation: CONT,
  });
  const packet = lab.offer({ message: prepared.message }).packet;

  const held = newHospital.receive(packet);
  assert.equal(held.outcome, 'DEFERRED');
  assert.equal(held.reason, 'UNKNOWN_GRANT');
  assert.equal(newHospital.incoming({ deferred: true }).length, 1);
  assert.throws(() => newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }), { code: 'UNKNOWN_REPORT' });

  newHospital.grant(newGrant(now, 'in'));
  newHospital.registerContinuation(continuationOnNew());
  const accepted = newHospital.retry({ peer: LAB, message: held.message });
  assert.equal(accepted.outcome, 'APPLIED');
  assert.equal(accepted.reason, 'REPORT_ACCEPTED');
  assert.equal(newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }).version, 1);
  assert.equal(newHospital.verify().continuations.certificates, 1);
  assert.equal(lab.acknowledge(accepted.receipt).state, 'DELIVERED');
  assert.equal(cert.body.continuation, CONT);
});

test('接续证明未登记、签名不符、字段不一致或超出指定补充范围时一律不得合法接续', (t) => {
  const env = trio(t);
  const { lab, next: newHospital, endpoints } = env;
  const now = env.now();
  lab.connect(newHospital.card());
  newHospital.connect(lab.card());
  lab.connect(env.old.card());
  lab.grant({ ...oldGrant(now), direction: 'out' });
  const oldSourceIssued = lab.issue({
    report: SOURCE_REPORT, referral: OLD_REF, subject: OLD_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '旧路线首版 OLD-ROUTE-BODY' },
  });
  lab.grant(newGrant(now, 'out'));
  newHospital.grant(newGrant(now, 'in'));
  lab.registerContinuation(continuationOnLab());
  newHospital.registerContinuation(continuationOnNew());
  const cert = lab.issueContinuation({ id: CONT }).cert;
  const issued = lab.issue({
    report: SUPPLEMENT_REPORT, referral: NEW_REF, subject: NEW_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '合法补充 SUPP-OK' },
  });
  const supplementReport = stripDigest(issued);
  const oldReport = stripDigest(oldSourceIssued);

  const craft = (message, payload) => seal({
    from: endpoints.lab, to: publicCard(endpoints.next), message,
    now, expires: now + 60_000, payload,
  });

  // A. 证明指向新院尚未登记的接续标识：暂存待登记，不采用。
  lab.registerContinuation({ ...continuationOnLab(), id: 'cont-other' });
  const otherCert = lab.issueContinuation({ id: 'cont-other' }).cert;
  const unregistered = newHospital.receive(craft('mismatch-unregistered', {
    grantId: GRANT_NEW, purpose: 'continuity', report: supplementReport, continuation: otherCert,
  }));
  assert.equal(unregistered.outcome, 'DEFERRED');
  assert.equal(unregistered.reason, 'CONTINUATION_UNREGISTERED');

  // B. 证明目标机构被改成旧院（即使实验室重新签名）：路由不符，终局拒绝。
  const reroutedBody = structuredClone(cert.body);
  reroutedBody.target.peer = OLD_HOSPITAL;
  const reroutedCert = signContinuationCertificate(reroutedBody, endpoints.lab);
  const rerouted = newHospital.receive(craft('mismatch-route', {
    grantId: GRANT_NEW, purpose: 'continuity', report: supplementReport, continuation: reroutedCert,
  }));
  assert.equal(rerouted.outcome, 'REJECTED');
  assert.equal(rerouted.reason, 'CONTINUATION_ROUTE');

  // C. 证明签名被篡改：签名核验失败，终局拒绝。
  const tamperedCert = structuredClone(cert);
  tamperedCert.signature = tamperedCert.signature.slice(0, 12)
    + (tamperedCert.signature[12] === 'A' ? 'B' : 'A') + tamperedCert.signature.slice(13);
  const badSignature = newHospital.receive(craft('mismatch-signature', {
    grantId: GRANT_NEW, purpose: 'continuity', report: supplementReport, continuation: tamperedCert,
  }));
  assert.equal(badSignature.outcome, 'REJECTED');
  assert.match(badSignature.reason, /^CONTINUATION_/);

  // D. 证明与本地登记字段不一致（清单截止版本不同）：终局拒绝。
  const changedBody = structuredClone(cert.body);
  changedBody.source.cutoffVersion = 2;
  changedBody.excluded.push({
    report: SOURCE_REPORT, version: 2,
    digest: '0'.repeat(64), signedAt: now,
  });
  const changedCert = signContinuationCertificate(changedBody, endpoints.lab);
  const mismatched = newHospital.receive(craft('mismatch-fields', {
    grantId: GRANT_NEW, purpose: 'continuity', report: supplementReport, continuation: changedCert,
  }));
  assert.equal(mismatched.outcome, 'REJECTED');
  assert.equal(mismatched.reason, 'CONTINUATION_MISMATCH');

  // E. 来件报告不属于接续证明指定的补充系列：接续范围不符，终局拒绝。
  const rogueIssued = lab.issue({
    report: 'scope-rogue', referral: NEW_REF, subject: NEW_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '另一个报告系列 SCOPE-ROGUE' },
  });
  const scopeRogue = stripDigest(rogueIssued);
  const outOfScope = newHospital.receive(craft('mismatch-scope', {
    grantId: GRANT_NEW, purpose: 'continuity', report: scopeRogue, continuation: cert,
  }));
  assert.equal(outOfScope.outcome, 'REJECTED');
  assert.equal(outOfScope.reason, 'CONTINUATION_SCOPE');
  assert.throws(() => newHospital.report({ peer: LAB, report: 'scope-rogue' }), { code: 'UNKNOWN_REPORT' });

  // F. 携带旧路线首版报告的接续报文先撞新许可范围：同样终局拒绝，不泄露正文。
  const oldRoute = newHospital.receive(craft('mismatch-old-route', {
    grantId: GRANT_NEW, purpose: 'continuity', report: oldReport, continuation: cert,
  }));
  assert.equal(oldRoute.outcome, 'REJECTED');
  assert.equal(oldRoute.reason, 'GRANT_SCOPE');
  assert.ok(!JSON.stringify(oldRoute.receipt).includes('OLD-ROUTE-BODY'));

  // G. 新院撤回自己的接收许可后，合法接续来件也被终局拒绝（许可不足）。
  newHospital.withdraw({ id: GRANT_NEW, direction: 'in', reason: '新院本次授权撤回' });
  const withdrawn = newHospital.receive(craft('mismatch-withdrawn', {
    grantId: GRANT_NEW, purpose: 'continuity', report: supplementReport, continuation: cert,
  }));
  assert.equal(withdrawn.outcome, 'REJECTED');
  assert.equal(withdrawn.reason, 'GRANT_WITHDRAWN');

  // 所有不符报文都没有成为正式收取，许可额度未被扣减，账本仍可核验。
  assert.throws(() => newHospital.report({ peer: LAB, report: SUPPLEMENT_REPORT }), { code: 'UNKNOWN_REPORT' });
  assert.equal(newHospital.grants().find((g) => g.id === GRANT_NEW).used, 0);
  assert.equal(newHospital.verify().receive.applied, 0);
  assert.equal(newHospital.verify().continuations.registered, 1);
});

test('旧院按原许可独立办理在途资料，接续之后仍拿不到只向新院批准的版本', (t) => {
  const env = trio(t);
  const { lab, old: oldHospital, next: newHospital } = env;
  const now = env.now();
  lab.connect(oldHospital.card());
  oldHospital.connect(lab.card());
  lab.connect(newHospital.card());
  newHospital.connect(lab.card());
  lab.grant({ ...oldGrant(now), direction: 'out' });
  oldHospital.grant({ ...oldGrant(now), direction: 'in', peer: LAB });
  lab.grant(newGrant(now, 'out'));
  newHospital.grant(newGrant(now, 'in'));
  lab.issue({
    report: SOURCE_REPORT, referral: OLD_REF, subject: OLD_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '旧院首份 OLD-ONLY' },
  });
  lab.registerContinuation(continuationOnLab());
  newHospital.registerContinuation(continuationOnNew());

  const oldPrepared = lab.prepare({
    grantId: GRANT_OLD, report: SOURCE_REPORT, version: 1, ttlMs: 60_000,
  });
  const oldPacket = lab.offer({ message: oldPrepared.message }).packet;
  const oldResult = oldHospital.receive(oldPacket);
  assert.equal(oldResult.outcome, 'APPLIED');
  assert.equal(lab.acknowledge(oldResult.receipt).state, 'DELIVERED');

  lab.issue({
    report: SUPPLEMENT_REPORT, referral: NEW_REF, subject: NEW_TOKEN, expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '只向新院批准的补充 NEW-ONLY' },
  });
  const newPrepared = lab.prepare({
    grantId: GRANT_NEW, report: SUPPLEMENT_REPORT, version: 1, ttlMs: 60_000, continuation: CONT,
  });
  const newPacket = lab.offer({ message: newPrepared.message }).packet;
  const newResult = newHospital.receive(newPacket);
  assert.equal(newResult.outcome, 'APPLIED');
  assert.equal(lab.acknowledge(newResult.receipt).state, 'DELIVERED');

  assert.throws(() => lab.prepare({
    grantId: GRANT_OLD, report: SUPPLEMENT_REPORT, version: 1, ttlMs: 1000, continuation: CONT,
  }), { code: 'GRANT_SCOPE' });
  assert.throws(() => oldHospital.receive(newPacket), { code: 'ROUTE' });
  assert.equal(oldHospital.verify().receive.applied, 1);
  assert.equal(newHospital.verify().receive.applied, 1);
  assert.equal(lab.verify().send.delivered, 2);
});

function cli(args, input) {
  return spawnSync(process.execPath, ['--no-warnings', 'bin/desk.js', ...args], {
    encoding: 'utf8', input,
  });
}

test('命令行提供接续登记、签发与查询接口并完成基础接线', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'clinical-continuation-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const identity = join(directory, 'cli-lab.json');
  const db = join(directory, 'cli-lab.sqlite');
  const created = cli(['identity-new', 'cli-lab', identity]);
  assert.equal(created.status, 0, created.stderr);
  const help = cli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  for (const command of ['continuation-add', 'continuation-issue', 'continuations', 'continuation-detail']) {
    assert.ok(help.stdout.includes(command), `帮助应列出 ${command}`);
  }
  const args = ['--db', db, '--identity', identity];
  const list = cli([...args, 'continuations', '-'], '{}');
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), []);
  const add = cli([...args, 'continuation-add', '-'], JSON.stringify({
    ...continuationInput,
    starts: Date.now() - 1000,
    ends: Date.now() + 300_000,
  }));
  assert.equal(add.status, 1);
  assert.equal(JSON.parse(add.stderr).code, 'UNKNOWN_PEER');
});
