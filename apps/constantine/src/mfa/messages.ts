/** SPEC-2FA §6 — kullanıcıya giden sabit metinler. */
export const MFA_REQUIRED_MESSAGE = 'İki adımlı doğrulama gerekli. Uygulamayı kapatıp açın ya da sayfayı yenileyip yeniden giriş yapın.';
export const MFA_FAILED_MESSAGE = 'Doğrulama kodu hatalı ya da süresi doldu.';
export const MFA_TOKEN_EXPIRED_MESSAGE = 'Doğrulama adımı zaman aşımına uğradı. Şifrenizi yeniden girin.';
export const MFA_LOCKED_MESSAGE = 'Çok fazla hatalı kod. Hesabın iki adımlı doğrulaması kilitlendi; yöneticiye başvurun.';
/** Yumuşak kilit (429 too_many_attempts + Retry-After); şartname metin vermiyor. */
export const MFA_SOFT_LOCKED_MESSAGE = 'Çok fazla hatalı kod. 15 dakika sonra tekrar deneyin.';
export const MFA_UNAVAILABLE_MESSAGE = 'Kodla doğrulama şu an kullanılamıyor. Kurtarma kodu kullanın ya da yöneticiye başvurun.';
export const PW_OR_CODE_FAILED_MESSAGE = 'Şifre ya da kod hatalı.';
export const TEMP_UNAVAILABLE_MESSAGE = 'Giriş geçici olarak yapılamıyor. Biraz sonra tekrar deneyin.';
export const SESSION_ENDED_MESSAGE = 'Oturum sona erdi. Yeniden giriş yapın.';
