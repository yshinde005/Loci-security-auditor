import { createHash } from 'node:crypto';

export interface User {
  id: string;
  email: string;
  role: 'admin' | 'user';
}

export function hashPassword(password: string): string {
  return createHash('sha256').update(password).digest('hex');
}

export function isAdmin(user: User): boolean {
  return user.role === 'admin';
}

export function buildQuery(table: string, id: string): string {
  return `SELECT * FROM ${table} WHERE id = '${id}'`;
}
