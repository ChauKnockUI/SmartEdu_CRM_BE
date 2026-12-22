import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../utils/jwt.util';
import { adminPrisma } from '../database/admin-db';

interface PlatformAdminInfo {
  id: number;
  email: string;
  full_name: string;
  createdAt: Date;
}

declare global {
  namespace Express {
    interface Request {
      platformAdmin?: PlatformAdminInfo;
    }
  }
}

/**
 * Nhớ kết quả tra tài khoản trong 30 giây để mỗi request không phải hỏi lại database.
 * Lưu cả promise: các request gửi cùng lúc khi mở trang dùng chung một truy vấn.
 * Phải gọi invalidatePlatformAdminCache khi sửa hoặc vô hiệu hóa tài khoản.
 */
const ADMIN_CACHE_TTL_MS = 30_000;
const adminCache = new Map<number, { value: Promise<PlatformAdminInfo | null>; expiresAt: number }>();

export const invalidatePlatformAdminCache = (id: number): void => {
  adminCache.delete(id);
};

const lookupAdmin = (id: number): Promise<PlatformAdminInfo | null> => {
  const hit = adminCache.get(id);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  const value = adminPrisma.platformAdmin
    .findFirst({ where: { id, is_active: true }, select: { id: true, email: true, full_name: true, createdAt: true } })
    .then((admin) => admin);
  const entry = { value, expiresAt: Date.now() + ADMIN_CACHE_TTL_MS };
  adminCache.set(id, entry);

  // Chỉ nhớ tài khoản hợp lệ; lỗi database hoặc tài khoản bị khóa thì lần sau hỏi lại.
  const forget = () => {
    if (adminCache.get(id) === entry) adminCache.delete(id);
  };
  value.then((admin) => { if (!admin) forget(); }, forget);
  return value;
};

/** Xác thực Super Admin: JWT scope 'platform' + tài khoản còn active trong platform_admins. */
export const authenticatePlatform = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      res.status(401).json({ status: 'error', message: 'Vui lòng đăng nhập' });
      return;
    }

    const decoded = verifyToken(header.split(' ')[1]);
    if (decoded.scope !== 'platform') {
      res.status(401).json({ status: 'error', message: 'Token không hợp lệ' });
      return;
    }

    const admin = await lookupAdmin(decoded.userId);
    if (!admin) {
      res.status(401).json({ status: 'error', message: 'Tài khoản không hợp lệ' });
      return;
    }

    req.platformAdmin = admin;
    next();
  } catch {
    res.status(401).json({ status: 'error', message: 'Token không hợp lệ hoặc đã hết hạn' });
  }
};
