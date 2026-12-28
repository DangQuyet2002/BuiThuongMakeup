import multer from 'multer';
import { randomBytes, createHash } from 'crypto';
import { existsSync, mkdirSync, unlinkSync, readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join, extname, basename } from 'path';
import { getSupabasePool } from '../db/supabase-sync.js';
import { logger } from './logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const UPLOADS_DIR = process.env.UPLOADS_DIR || join(__dirname, '..', 'uploads');

if (!existsSync(UPLOADS_DIR)) {
  mkdirSync(UPLOADS_DIR, { recursive: true });
}

export const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 5);

// Chỉ nhận ảnh. Không dựa vào phần mở rộng tên file do người dùng đặt.
const ALLOWED = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = ALLOWED[file.mimetype] || '.jpg';
    const stamp = Date.now().toString(36);
    const rand = randomBytes(4).toString('hex');
    cb(null, `anh-${stamp}-${rand}${ext}`);
  },
});

function fileFilter(req, file, cb) {
  if (ALLOWED[file.mimetype]) return cb(null, true);
  const err = new Error('Chỉ nhận file ảnh JPG, PNG, WEBP hoặc GIF');
  err.code = 'INVALID_FILE_TYPE';
  cb(err);
}

export const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 5 },
});

// Tên file -> đường dẫn công khai dùng được trong thẻ <img src>
export function publicUrl(filename) {
  if (!filename) return null;
  return '/uploads/' + filename;
}

/* ===== Cloudinary CDN (tuỳ chọn, miễn phí 25GB, giữ nguyên ảnh gốc) ===== */

function cloudinaryConfig() {
  const cloudName = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = (process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = (process.env.CLOUDINARY_API_SECRET || '').trim();
  const folder = (process.env.CLOUDINARY_FOLDER || 'buithuong-makeup').trim();
  return { cloudName, apiKey, apiSecret, folder };
}

export function isCloudinaryEnabled() {
  const c = cloudinaryConfig();
  return Boolean(c.cloudName && c.apiKey && c.apiSecret);
}

function signCloudinary(params, apiSecret) {
  const sorted = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return createHash('sha1').update(sorted + apiSecret).digest('hex');
}

/**
 * Đẩy ảnh gốc lên Cloudinary và trả về URL CDN (https://res.cloudinary.com/...)
 */
export async function uploadToCloudinary(filePath, filename, mimeType) {
  const { cloudName, apiKey, apiSecret, folder } = cloudinaryConfig();
  if (!cloudName || !apiKey || !apiSecret) return null;

  const buf = readFileSync(filePath);
  const timestamp = Math.floor(Date.now() / 1000);
  const publicId = basename(filename, extname(filename));
  const paramsToSign = { folder, public_id: publicId, timestamp };
  const signature = signCloudinary(paramsToSign, apiSecret);

  const form = new FormData();
  form.append('file', new Blob([buf], { type: mimeType || 'image/jpeg' }), filename);
  form.append('api_key', apiKey);
  form.append('timestamp', String(timestamp));
  form.append('folder', folder);
  form.append('public_id', publicId);
  form.append('signature', signature);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`;
  const res = await fetch(endpoint, { method: 'POST', body: form });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.secure_url) {
    throw new Error(json?.error?.message || `Cloudinary trả lỗi ${res.status}`);
  }

  // Xoá bản tạm trên đĩa sau khi đã lên Cloudinary thành công
  try { unlinkSync(filePath); } catch {}
  logger.info({ filename, url: json.secure_url, bytes: json.bytes }, '[Cloudinary] Đã tải ảnh lên CDN');
  return json.secure_url;
}

/**
 * Xoá ảnh trên Cloudinary nếu URL thuộc tài khoản Cloudinary đang cấu hình
 */
export async function deleteFromCloudinary(url) {
  const { cloudName, apiKey, apiSecret } = cloudinaryConfig();
  if (!cloudName || !apiKey || !apiSecret || !url) return false;
  if (!String(url).includes(`res.cloudinary.com/${cloudName}/`)) return false;

  // Trích xuất public_id từ URL: .../image/upload/(v12345/)?<public_id>.<ext>
  const m = String(url).match(/\/image\/upload\/(?:v\d+\/)?(.+?)(?:\.[a-zA-Z0-9]+)?(?:\?.*)?$/);
  if (!m || !m[1]) return false;

  const publicId = decodeURIComponent(m[1]);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signCloudinary({ public_id: publicId, timestamp }, apiSecret);

  const form = new FormData();
  form.append('public_id', publicId);
  form.append('api_key', apiKey);
  form.append('timestamp', String(timestamp));
  form.append('signature', signature);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/destroy`;
  const res = await fetch(endpoint, { method: 'POST', body: form });
  if (res.ok) {
    logger.info({ publicId }, '[Cloudinary] Đã xoá ảnh trên CDN');
    return true;
  }
  return false;
}

/**
 * Lưu ảnh lên Supabase Cloud
 */
export async function saveUploadToCloud(filename, filePathOrBuffer, mimeType) {
  const p = getSupabasePool();
  if (!p) return;

  try {
    const client = await p.connect();
    try {
      let data;
      if (Buffer.isBuffer(filePathOrBuffer)) {
        data = filePathOrBuffer;
      } else if (existsSync(filePathOrBuffer)) {
        data = readFileSync(filePathOrBuffer);
      } else {
        return;
      }

      const mime = mimeType || (filename.endsWith('.png') ? 'image/png' : filename.endsWith('.webp') ? 'image/webp' : 'image/jpeg');

      await client.query(`
        INSERT INTO uploaded_files (filename, mime_type, data, size)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (filename) DO UPDATE SET data = EXCLUDED.data, size = EXCLUDED.size
      `, [filename, mime, data, data.length]);

      // Đồng bộ vào Supabase Storage Bucket (uploads)
      await client.query(`
        INSERT INTO storage.objects (bucket_id, name, owner, metadata, version)
        VALUES ('uploads', $1, NULL, jsonb_build_object('size', $2::bigint, 'mimetype', $3::text), '1')
        ON CONFLICT (bucket_id, name) DO UPDATE SET metadata = EXCLUDED.metadata
      `, [filename, data.length, mime]).catch(() => {});

      logger.info({ filename, size: data.length }, '[Supabase Storage] Đã lưu ảnh lên Cloud');
    } finally {
      client.release();
    }
  } catch (err) {
    logger.warn({ error: err.message, filename }, '[Supabase Storage] Lỗi lưu ảnh lên Cloud');
  }
}

/**
 * Tải ảnh từ Supabase Cloud về nếu máy chủ bị restart mất cache đĩa
 */
export async function getUploadFromCloud(filename) {
  const p = getSupabasePool();
  if (!p) return null;

  try {
    const client = await p.connect();
    try {
      const res = await client.query('SELECT filename, mime_type, data FROM uploaded_files WHERE filename = $1', [filename]);
      if (res.rows.length === 0) return null;
      return res.rows[0];
    } finally {
      client.release();
    }
  } catch (err) {
    logger.warn({ error: err.message, filename }, '[Supabase Storage] Lỗi đọc ảnh từ Cloud');
    return null;
  }
}

/**
 * Xoá ảnh khỏi Supabase Cloud
 */
export async function deleteUploadFromCloud(filename) {
  const p = getSupabasePool();
  if (!p) return;

  try {
    const client = await p.connect();
    try {
      await client.query('DELETE FROM uploaded_files WHERE filename = $1', [filename]);
      await client.query("DELETE FROM storage.objects WHERE bucket_id = 'uploads' AND name = $1", [filename]).catch(() => {});
      logger.info({ filename }, '[Supabase Storage] Đã xoá ảnh trên Cloud');
    } finally {
      client.release();
    }
  } catch (err) {
    logger.warn({ error: err.message, filename }, '[Supabase Storage] Lỗi xoá ảnh trên Cloud');
  }
}

// Xoá file khỏi đĩa và đám mây
export function removeUpload(urlOrName) {
  if (!urlOrName) return false;

  const raw = String(urlOrName);
  if (/^https?:\/\//i.test(raw)) {
    deleteFromCloudinary(raw).catch(() => {});
    return true;
  }

  let name = raw;
  if (name.startsWith('/uploads/')) name = name.slice('/uploads/'.length);

  name = basename(name);
  if (!name) return false;

  // Xoá khỏi Supabase Cloud
  deleteUploadFromCloud(name).catch(() => {});

  const full = join(UPLOADS_DIR, name);
  if (!full.startsWith(UPLOADS_DIR)) return false;

  try {
    if (!existsSync(full)) return false;
    unlinkSync(full);
    return true;
  } catch (e) {
    console.warn(`  (cảnh báo) không xoá được ảnh ${name}: ${e.code || e.message}`);
    return false;
  }
}

export function uploadsStatus() {
  return {
    dir: UPLOADS_DIR,
    maxMb: MAX_UPLOAD_MB,
    accepted: Object.keys(ALLOWED),
    cloudinary: isCloudinaryEnabled(),
  };
}
