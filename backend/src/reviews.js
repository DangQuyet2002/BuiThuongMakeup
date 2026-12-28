import { db } from '../db/database.js';

const VALID_STATUSES = ['pending', 'approved', 'hidden'];

function text(v, max = 600) {
  return String(v ?? '').trim().slice(0, max);
}

export function listApprovedReviews() {
  return db.prepare(`
    SELECT id, author, service, rating, content, created_at
    FROM reviews
    WHERE status = 'approved'
    ORDER BY id DESC
  `).all();
}

export function listAdminReviews({ status } = {}) {
  const hasFilter = status && VALID_STATUSES.includes(status);
  const sql = `
    SELECT id, author, service, rating, content, status, created_at
    FROM reviews
    ${hasFilter ? 'WHERE status = ?' : ''}
    ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, id DESC
  `;
  return hasFilter ? db.prepare(sql).all(status) : db.prepare(sql).all();
}

export function reviewStats() {
  const rows = db.prepare(`
    SELECT status, COUNT(*) c FROM reviews GROUP BY status
  `).all();
  const map = { pending: 0, approved: 0, hidden: 0 };
  let total = 0;
  for (const r of rows) {
    if (r.status in map) map[r.status] = r.c;
    total += r.c;
  }
  return { total, ...map };
}

export function createReview(data = {}) {
  const author = text(data.author, 80);
  const service = text(data.service, 80) || null;
  const content = text(data.content, 600);
  const ratingRaw = Number(data.rating);
  const rating = Number.isFinite(ratingRaw) ? Math.max(1, Math.min(5, Math.round(ratingRaw))) : 5;

  if (author.length < 2) {
    return { ok: false, error: 'Vui lòng nhập tên của bạn (tối thiểu 2 ký tự)' };
  }
  if (content.length < 5) {
    return { ok: false, error: 'Vui lòng nhập nội dung đánh giá (tối thiểu 5 ký tự)' };
  }

  const info = db.prepare(`
    INSERT INTO reviews (author, service, rating, content, status)
    VALUES (?, ?, ?, ?, 'pending')
  `).run(author, service, rating, content);

  const created = db.prepare('SELECT id, author, service, rating, content, status, created_at FROM reviews WHERE id = ?').get(info.lastInsertRowid);
  return { ok: true, data: created };
}

export function setReviewStatus(id, status) {
  if (!VALID_STATUSES.includes(status)) {
    return { ok: false, error: 'Trạng thái không hợp lệ' };
  }
  const changes = db.prepare('UPDATE reviews SET status = ? WHERE id = ?').run(status, Number(id)).changes;
  if (!changes) return { ok: false, error: 'Không tìm thấy đánh giá' };
  const row = db.prepare('SELECT id, author, service, rating, content, status, created_at FROM reviews WHERE id = ?').get(Number(id));
  return { ok: true, data: row };
}

export function deleteReview(id) {
  const changes = db.prepare('DELETE FROM reviews WHERE id = ?').run(Number(id)).changes;
  if (!changes) return { ok: false, error: 'Không tìm thấy đánh giá' };
  return { ok: true };
}
