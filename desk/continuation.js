import {
  checkContinuationCertificate, ensure, hash, id, int, shape,
  signContinuationCertificate,
} from '../exchange/wire.js';
import { event, json, parse } from './database.js';

const purposes = ['consultation', 'continuity'];
const maxGrantDuration = 90 * 24 * 3600 * 1000;

function decision(outcome, reason) {
  return { outcome, reason };
}

function describeRow(row, certificatePresent) {
  return {
    id: row.id,
    direction: row.direction,
    peer: row.peer,
    grantId: row.grant_id,
    referral: row.referral,
    subject: row.subject,
    purpose: row.purpose,
    sourcePeer: row.source_peer,
    sourceReferral: row.source_referral,
    sourceReport: row.source_report,
    cutoffVersion: row.cutoff_version,
    targetReport: row.target_report,
    starts: row.starts,
    ends: row.ends,
    created: row.created,
    certificate: certificatePresent,
  };
}

function grantView(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    direction: row.direction,
    peer: row.peer,
    referral: row.referral,
    subject: row.subject,
    purpose: row.purpose,
    starts: row.starts,
    ends: row.ends,
    allowance: row.allowance,
    used: row.used,
    withdrawn: row.withdrawn,
    reason: row.reason,
  };
}

/**
 * 转诊接续登记与接续证明。
 *
 * 一条接续记录把旧转诊路线（source*，旧院及其病例令牌只以摘要/标识形式存在）
 * 与新转诊路线（本行 referral/subject，新院自己的病例令牌）绑定。
 * 签发侧（实验室，direction=out）据此签发签名的 referral-continuation/1 证明，
 * 证明列出未纳入本次授权的早期材料摘要清单；接收侧（新院，direction=in）
 * 核验证明与本地登记、新许可和来件范围完全一致后才允许按接续办理。
 */
export class Continuations {
  constructor(db, identity) {
    this.db = db;
    this.identity = identity;
  }

  row(idValue, direction) {
    const value = this.db.one('SELECT * FROM continuations WHERE id=? AND direction=?',
      id(idValue), direction === 'out' ? 'out' : 'in');
    ensure(value, 'UNKNOWN_CONTINUATION', '转诊接续未登记');
    return value;
  }

  findRow(idValue, direction) {
    return this.db.one('SELECT * FROM continuations WHERE id=? AND direction=?',
      id(idValue), direction === 'out' ? 'out' : 'in');
  }

  add(input, now) {
    shape(input, [
      'id', 'direction', 'peer', 'grantId', 'referral', 'subject', 'purpose',
      'sourcePeer', 'sourceReferral', 'sourceReport', 'cutoffVersion',
      'targetReport', 'starts', 'ends',
    ]);
    const continuationId = id(input.id);
    const direction = input.direction === 'out' || input.direction === 'in' ? input.direction : null;
    ensure(direction, 'FORMAT', '接续方向需为 in 或 out');
    const peer = id(input.peer);
    const grantId = id(input.grantId);
    const referral = id(input.referral);
    const subject = id(input.subject);
    ensure(purposes.includes(input.purpose), 'FORMAT', '接续用途无效');
    const sourcePeer = id(input.sourcePeer);
    const sourceReferral = id(input.sourceReferral);
    const sourceReport = id(input.sourceReport);
    const targetReport = id(input.targetReport);
    const cutoffVersion = int(input.cutoffVersion, 1, 1_000_000);
    int(input.starts);
    int(input.ends);
    ensure(input.ends > Math.max(now, input.starts) && input.ends - input.starts <= maxGrantDuration,
      'FORMAT', '接续生效范围无效');
    ensure(this.db.one('SELECT institution FROM peers WHERE institution=?', peer),
      'UNKNOWN_PEER', '接续目标对端未登记');

    const grant = this.db.one('SELECT * FROM grants WHERE id=? AND direction=?', grantId, direction);
    ensure(grant, 'CONTINUATION_GRANT', '接续关联的新转诊许可不存在');
    ensure(grant.peer === peer && grant.referral === referral && grant.subject === subject
      && grant.purpose === input.purpose, 'CONTINUATION_GRANT', '接续范围与新转诊许可不一致');

    const columns = {
      peer: 'peer', grantId: 'grant_id', referral: 'referral', subject: 'subject',
      purpose: 'purpose', sourcePeer: 'source_peer', sourceReferral: 'source_referral',
      sourceReport: 'source_report', cutoffVersion: 'cutoff_version',
      targetReport: 'target_report', starts: 'starts', ends: 'ends',
    };
    const fields = {
      peer, grantId, referral, subject, purpose: input.purpose,
      sourcePeer, sourceReferral, sourceReport, cutoffVersion, targetReport,
      starts: input.starts, ends: input.ends,
    };
    const previous = this.findRow(continuationId, direction);
    if (previous) {
      for (const [field, column] of Object.entries(columns)) {
        ensure(previous[column] === fields[field], 'CONTINUATION_CONFLICT',
          '已有接续登记不能用同一标识改写范围');
      }
      return event(continuationId, this.describe(previous));
    }

    if (direction === 'out') {
      const sourceGrant = this.db.one(
        "SELECT id FROM grants WHERE direction='out' AND peer=? AND referral=?",
        sourcePeer, sourceReferral);
      ensure(sourceGrant, 'CONTINUATION_SOURCE', '旧转诊路线缺少实验室原发送许可');
      const sourceSeries = this.db.one('SELECT DISTINCT referral FROM reports WHERE report=?', sourceReport);
      ensure(sourceSeries && sourceSeries.referral === sourceReferral,
        'CONTINUATION_SOURCE', '早期签发报告不属于旧转诊路线');
      const prefix = this.db.one('SELECT COUNT(*) AS total FROM reports WHERE report=? AND version<=?',
        sourceReport, cutoffVersion);
      ensure(prefix.total >= cutoffVersion, 'CONTINUATION_SOURCE', '接续截止版本之前的签发记录不完整');
    }

    this.db.run(`INSERT INTO continuations(id,direction,peer,grant_id,referral,subject,purpose,
      source_peer,source_referral,source_report,cutoff_version,target_report,starts,ends,created)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    continuationId, direction, peer, grantId, referral, subject, input.purpose,
    sourcePeer, sourceReferral, sourceReport, cutoffVersion, targetReport,
    input.starts, input.ends, now);
    return event(continuationId, this.describe(this.row(continuationId, direction)));
  }

  describe(row) {
    const certificate = this.db.one('SELECT 1 FROM continuation_certs WHERE continuation=? AND side=?',
      row.id, row.direction === 'out' ? 'issued' : 'received');
    return describeRow(row, Boolean(certificate));
  }

  list(query = {}) {
    shape(query, [], ['direction', 'peer']);
    const direction = query.direction === undefined ? null : query.direction;
    ensure(direction === null || direction === 'in' || direction === 'out', 'FORMAT', '接续方向无效');
    const peer = query.peer === undefined ? null : id(query.peer);
    return this.db.all(`SELECT * FROM continuations
      WHERE (? IS NULL OR direction=?) AND (? IS NULL OR peer=?) ORDER BY direction,id`,
    direction, direction, peer, peer).map((row) => this.describe(row));
  }

  detail(query) {
    shape(query, ['id', 'direction']);
    const row = this.row(query.id, query.direction);
    const side = row.direction === 'out' ? 'issued' : 'received';
    const certRow = this.db.one('SELECT * FROM continuation_certs WHERE continuation=? AND side=?',
      row.id, side);
    const grant = this.db.one('SELECT * FROM grants WHERE id=? AND direction=?', row.grant_id, row.direction);
    const sourceMaterials = row.direction === 'out'
      ? this.db.all(`SELECT report,version,content_hash AS digest,signed_at AS signedAt
          FROM reports WHERE report=? AND version<=? ORDER BY version`,
        row.source_report, row.cutoff_version)
      : [];
    const deliveries = this.db.all(`SELECT message,peer,report,version,state,continuation,receipt_at AS receiptAt
      FROM outgoing WHERE continuation=? ORDER BY created,message`, row.id);
    const receipts = row.direction === 'in'
      ? this.db.all(`SELECT peer,message,outcome,reason,last_attempt AS lastAttempt,continuation
          FROM incoming WHERE continuation=? ORDER BY last_attempt,message`, row.id)
      : [];
    const received = row.direction === 'in'
      ? this.db.all(`SELECT report,version,referral,subject,content_hash AS digest,received_at AS receivedAt,
          source_message AS sourceMessage,grant_id AS grantId
          FROM received_reports WHERE peer=? AND referral=? ORDER BY report,version`,
        row.peer, row.referral)
      : [];
    return {
      ...this.describe(row),
      grant: grantView(grant),
      certificate: certRow ? parse(certRow.cert) : null,
      certificateHash: certRow?.cert_hash ?? null,
      sourceMaterials,
      deliveries,
      receipts,
      received,
    };
  }

  /** 实验室签发（或取回已签发的）接续证明；证明只含早期材料摘要，不含旧病例令牌或正文。 */
  certificateFor(row, now) {
    const saved = this.db.one('SELECT cert FROM continuation_certs WHERE continuation=? AND side=\'issued\'',
      row.id);
    if (saved) {
      return parse(saved.cert);
    }
    const excluded = this.db.all(`SELECT report,version,content_hash AS digest,signed_at AS signedAt
      FROM reports WHERE report=? AND version<=? ORDER BY version`,
    row.source_report, row.cutoff_version).map((item) => ({
      report: item.report,
      version: item.version,
      digest: item.digest,
      signedAt: item.signedAt,
    }));
    ensure(excluded.length === row.cutoff_version, 'CONTINUATION_SOURCE', '早期材料清单与签发记录不一致');
    const cert = signContinuationCertificate({
      continuation: row.id,
      issuer: this.identity.institution,
      target: {
        peer: row.peer,
        referral: row.referral,
        subject: row.subject,
        purpose: row.purpose,
        grantId: row.grant_id,
      },
      source: {
        peer: row.source_peer,
        referral: row.source_referral,
        report: row.source_report,
        cutoffVersion: row.cutoff_version,
      },
      excluded,
      targetReport: row.target_report,
      starts: row.starts,
      ends: row.ends,
      issuedAt: now,
    }, this.identity);
    this.db.run(`INSERT INTO continuation_certs(continuation,side,issuer,cert,cert_hash,created)
      VALUES (?,?,?,?,?,?) ON CONFLICT(continuation,side) DO UPDATE SET
        cert=excluded.cert,cert_hash=excluded.cert_hash,created=excluded.created`,
    row.id, 'issued', this.identity.institution, json(cert), hash(cert), now);
    return cert;
  }

  issueCertificate(input, now) {
    shape(input, ['id']);
    const row = this.row(input.id, 'out');
    const cert = this.certificateFor(row, now);
    return event(row.id, { continuation: this.describe(row), cert }, { certHash: hash(cert) });
  }

  /** 发送准备时校验接续与许可、报告范围一致，并取得随件证明。 */
  prepareForDelivery(continuationId, grant, report, now) {
    const row = this.row(continuationId, 'out');
    ensure(row.grant_id === grant.id && row.peer === grant.peer
      && row.referral === grant.referral && row.subject === grant.subject
      && row.purpose === grant.purpose, 'CONTINUATION_GRANT', '接续路线与本次发送许可不一致');
    ensure(report.report === row.target_report
      && report.referral === row.referral && report.subject === row.subject,
    'CONTINUATION_SCOPE', '补充报告不在接续证明指定的新路线范围内');
    return this.certificateFor(row, now);
  }

  /**
   * 接收侧核验随件接续证明。成功返回证明正文；任何政策不符返回应签发的决策，
   * 使调用方按既有回执流程办理，而不会把报文当作已合法接续。
   */
  acceptIncoming(certInput, header, now, senderCard) {
    let body;
    try {
      body = checkContinuationCertificate(certInput, senderCard);
    } catch (error) {
      return {
        decision: decision('REJECTED',
          error.code === 'SIGNATURE' || error.code === 'KEY' ? 'CONTINUATION_SIGNATURE' : 'CONTINUATION_FORMAT'),
      };
    }
    if (body.target.peer !== header.to) {
      return { decision: decision('REJECTED', 'CONTINUATION_ROUTE') };
    }
    const row = this.findRow(body.continuation, 'in');
    if (!row) {
      return { decision: decision('DEFERRED', 'CONTINUATION_UNREGISTERED') };
    }
    const matches = row.peer === header.from
      && row.grant_id === body.target.grantId
      && row.referral === body.target.referral
      && row.subject === body.target.subject
      && row.purpose === body.target.purpose
      && row.source_peer === body.source.peer
      && row.source_referral === body.source.referral
      && row.source_report === body.source.report
      && row.cutoff_version === body.source.cutoffVersion
      && row.target_report === body.targetReport
      && row.starts === body.starts && row.ends === body.ends;
    if (!matches) {
      return { decision: decision('REJECTED', 'CONTINUATION_MISMATCH') };
    }
    if (now < row.starts || now >= row.ends) {
      return { decision: decision('REJECTED', 'CONTINUATION_WINDOW') };
    }
    this.db.run(`INSERT INTO continuation_certs(continuation,side,issuer,cert,cert_hash,created)
      VALUES (?,?,?,?,?,?) ON CONFLICT(continuation,side) DO UPDATE SET
        cert=excluded.cert,cert_hash=excluded.cert_hash,created=excluded.created`,
    row.id, 'received', body.issuer, json(certInput), hash(certInput), now);
    return { body, cert: certInput };
  }
}
