import {
  closeReceipt, envelopeRoute, ensure, hash, id, int, openEnvelope, shape,
} from './wire.js';
import { event, json, parse } from '../desk/database.js';
import { validateReport } from '../desk/reports.js';
import { maximumTtl } from './dispatch.js';

const clockSkew = 300_000;

function decision(outcome, reason) {
  return { outcome, reason };
}

function incomingSummary(row) {
  return {
    peer: row.peer,
    message: row.message,
    packetHash: row.packet_hash,
    outcome: row.outcome,
    reason: row.reason,
    lastAttempt: row.last_attempt,
    expires: row.expires,
    continuation: row.continuation ?? null,
  };
}

export class Intake {
  constructor(db, identity, authority, reports, continuations) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.reports = reports;
    this.continuations = continuations;
  }

  incoming(peer, message) {
    return this.db.one('SELECT * FROM incoming WHERE peer=? AND message=?', id(peer), id(message));
  }

  decide(packet, payload, now, senderCard) {
    const { header } = packet;
    ensure(header.expires - header.issued <= maximumTtl, 'FORMAT', '密封有效期超出上限');
    shape(payload, ['grantId', 'purpose', 'report'], ['continuation']);
    id(payload.grantId);
    id(payload.purpose);
    const report = validateReport(payload.report);
    ensure(report.signedAt <= header.issued, 'FORMAT', '报告签发时刻晚于密封时刻');
    if (now >= header.expires) {
      return decision('REJECTED', 'EXPIRED');
    }
    if (header.issued > now + clockSkew) {
      return decision('DEFERRED', 'FUTURE_ISSUED');
    }
    const grant = this.authority.grant(payload.grantId, 'in');
    const violation = this.authority.activeGrant(grant, {
      peer: header.from,
      subject: report.subject,
      referral: report.referral,
      purpose: payload.purpose,
    }, now);
    if (violation) {
      if (violation === 'UNKNOWN_GRANT' || (violation === 'GRANT_WINDOW' && now < grant.starts)) {
        return decision('DEFERRED', violation);
      }
      return decision('REJECTED', violation);
    }

    let continuationId = null;
    if (payload.continuation !== undefined) {
      ensure(this.continuations, 'CONTINUATION_UNAVAILABLE', '接续办理未启用');
      const accepted = this.continuations.acceptIncoming(
        payload.continuation, header, now, senderCard);
      if (accepted.decision) {
        return accepted.decision;
      }
      const certBody = accepted.body;
      continuationId = certBody.continuation;
      if (report.report !== certBody.targetReport
        || report.referral !== certBody.target.referral
        || report.subject !== certBody.target.subject) {
        return decision('REJECTED', 'CONTINUATION_SCOPE');
      }
      if (grant.id !== certBody.target.grantId
        || grant.referral !== certBody.target.referral
        || grant.subject !== certBody.target.subject
        || grant.purpose !== certBody.target.purpose) {
        return decision('REJECTED', 'CONTINUATION_GRANT_SCOPE');
      }
    }

    const existing = this.db.one(`SELECT 1 FROM received_reports WHERE peer=? AND report=? AND version=?`,
      header.from, report.report, report.version);
    if (!existing && grant.used >= grant.allowance) {
      return decision('REJECTED', 'GRANT_LIMIT');
    }
    const result = this.reports.decide(report, header.from, header.message, grant.id, now);
    if (result.outcome === 'APPLIED') {
      this.authority.consume(grant);
    }
    return { ...result, continuationId };
  }

  receive(packet, now) {
    const header = envelopeRoute(packet);
    ensure(header.to === this.identity.institution, 'ROUTE', '密封件不是寄给本机构');
    const digest = hash(packet);
    const previous = this.incoming(header.from, header.message);
    if (previous && previous.packet_hash === digest && previous.outcome !== 'DEFERRED') {
      return event(header.message, { ...incomingSummary(previous), receipt: parse(previous.receipt) },
        { digest, replay: true });
    }
    const peer = this.authority.peer(header.from, false);
    const payload = openEnvelope(packet, this.identity, peer);
    ensure(!previous || previous.packet_hash === digest, 'MESSAGE_CONFLICT', '同一送件标识的密文不同');
    const peerRow = this.authority.peerRow(header.from);
    let result = peerRow.disabled === null
      ? this.decide(packet, payload, now, peer)
      : decision('REJECTED', 'PEER_DISABLED');
    if (!previous && result.outcome === 'DEFERRED') {
      const held = this.db.one("SELECT COUNT(*) AS total FROM incoming WHERE peer=? AND outcome='DEFERRED'",
        header.from);
      if (held.total >= 1000) {
        result = decision('REJECTED', 'HOLD_LIMIT');
      }
    }
    if (previous && result.outcome === previous.outcome && result.reason === previous.reason) {
      return event(header.message, { ...incomingSummary(previous), receipt: parse(previous.receipt) },
        { digest, replay: true });
    }
    const receipt = closeReceipt(packet, result, this.identity, now);
    const retained = result.outcome === 'DEFERRED' ? json(packet) : null;
    this.db.run(`INSERT INTO incoming(peer,message,packet_hash,packet,outcome,reason,last_attempt,expires,receipt,continuation)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(peer,message) DO UPDATE SET packet=excluded.packet, outcome=excluded.outcome,
      reason=excluded.reason,last_attempt=excluded.last_attempt,receipt=excluded.receipt,
      continuation=excluded.continuation`,
    header.from, header.message, digest, retained, result.outcome, result.reason, now, header.expires,
    json(receipt), result.continuationId ?? null);
    return event(header.message, { ...incomingSummary(this.incoming(header.from, header.message)), receipt },
      { digest, ...result });
  }

  retry(input, now) {
    shape(input, ['peer', 'message']);
    const row = this.incoming(input.peer, input.message);
    ensure(row, 'UNKNOWN_MESSAGE', '收件不存在');
    if (row.outcome !== 'DEFERRED') {
      return event(input.message, { ...incomingSummary(row), receipt: parse(row.receipt) });
    }
    ensure(row.packet, 'INTEGRITY', '待重审收件缺少原密文');
    return this.receive(parse(row.packet), now);
  }

  expire(peer, now, limit) {
    const rows = this.db.all(`SELECT * FROM incoming WHERE outcome='DEFERRED' AND expires<=?
      AND (? IS NULL OR peer=?) ORDER BY expires,message LIMIT ?`, now, peer, peer, limit);
    return rows.map((row) => this.receive(parse(row.packet), now).value);
  }

  list(input) {
    shape(input, [], ['peer', 'deferred', 'limit']);
    const peer = input.peer === undefined ? null : id(input.peer);
    ensure(input.deferred === undefined || typeof input.deferred === 'boolean', 'FORMAT', '待重审条件应为布尔值');
    return this.db.all(`SELECT * FROM incoming
      WHERE (? IS NULL OR peer=?) AND (?=0 OR outcome='DEFERRED')
      ORDER BY last_attempt,message LIMIT ?`, peer, peer, Number(input.deferred === true),
    int(input.limit ?? 100, 1, 500)).map(incomingSummary);
  }

  details(input) {
    shape(input, ['peer', 'message']);
    const row = this.incoming(input.peer, input.message);
    ensure(row, 'UNKNOWN_MESSAGE', '收件不存在');
    return { ...incomingSummary(row), receipt: parse(row.receipt) };
  }
}
