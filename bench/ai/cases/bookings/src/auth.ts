import type { NextFunction, Request, Response } from 'express';

export function requireMember(req: Request, res: Response, next: NextFunction) {
  if (!req.headers.authorization) return res.status(401).json({ error: 'Sign in first' });
  next();
}

export function requireManager(req: Request, res: Response, next: NextFunction) {
  if (req.headers['x-role'] !== 'manager') return res.status(403).json({ error: 'Managers only' });
  next();
}
