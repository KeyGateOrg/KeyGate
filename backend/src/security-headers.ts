import type { FastifyReply } from 'fastify';
import type { ServerResponse } from 'http';

/**
 * Security headers are applied centrally so every response carries them, including the streaming
 * passthrough path that writes directly to the raw Node response and therefore bypasses Fastify's
 * `onSend` hook.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
};

/** Adds the headers through Fastify's reply API (the normal `onSend` path). */
export function applySecurityHeaders(reply: FastifyReply, secure: boolean): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.header(name, value);
  // HSTS is only meaningful (and only safe) on a TLS connection.
  if (secure) reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

/** Adds the headers to a raw Node response before a direct `writeHead`. */
export function applyRawSecurityHeaders(res: ServerResponse, secure: boolean): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}
