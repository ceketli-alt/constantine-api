/** SPEC-2FA — server.ts'in tek giriş noktası. Import yan etkisiz. */
export { mfaFlagOn, AUTH_2FA_ENV_KEYS } from './flag.js';
export { createMfa, type Mfa } from './service.js';
