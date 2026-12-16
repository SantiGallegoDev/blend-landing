// Cliente de Better Auth para los scripts del navegador del panel.
import { createAuthClient } from 'better-auth/client';
import { twoFactorClient } from 'better-auth/client/plugins';
import { passkeyClient } from '@better-auth/passkey/client';

export const authClient = createAuthClient({
  basePath: '/admin/api/auth',
  plugins: [twoFactorClient(), passkeyClient()],
});

const GENERIC = 'Algo salió mal. Inténtalo de nuevo.';
const TOO_MANY = 'Demasiados intentos. Espera un momento.';

// Mensajes en español para los códigos de error de Better Auth. Lo que no esté aquí se muestra como un
// error genérico: el texto original viene en inglés y no le sirve a quien usa el panel.
const messages: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: 'Correo o contraseña incorrectos.',
  UNAUTHORIZED: 'Correo o contraseña incorrectos.',
  INVALID_EMAIL: 'Escribe un correo válido.',
  INVALID_PASSWORD: 'La contraseña no es correcta.',
  PASSWORD_TOO_SHORT: 'La contraseña debe tener al menos 12 caracteres.',
  PASSWORD_TOO_LONG: 'La contraseña es demasiado larga (máximo 128 caracteres).',
  INVALID_CODE: 'El código no es válido. Revisa la hora del teléfono e inténtalo de nuevo.',
  INVALID_BACKUP_CODE: 'Ese código de respaldo no es válido o ya se usó.',
  INVALID_TWO_FACTOR_COOKIE: 'La verificación venció. Vuelve a iniciar sesión.',
  OTP_HAS_EXPIRED: 'El código venció. Vuelve a iniciar sesión.',
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: 'Demasiados intentos. Vuelve a iniciar sesión.',
  ACCOUNT_TEMPORARILY_LOCKED: 'Demasiados códigos errados. Espera 15 minutos e inténtalo de nuevo.',
  TOO_MANY_REQUESTS: TOO_MANY,
  SESSION_EXPIRED: 'Tu sesión se cerró. Entra de nuevo.',
  SESSION_NOT_FRESH: 'Por seguridad, vuelve a iniciar sesión para hacer este cambio.',
  // Huella o rostro (passkeys)
  AUTH_CANCELLED: 'Se canceló antes de terminar. Inténtalo de nuevo.',
  REGISTRATION_CANCELLED: 'Se canceló antes de terminar. Inténtalo de nuevo.',
  PREVIOUSLY_REGISTERED: 'Este dispositivo ya estaba activado.',
  AUTHENTICATION_FAILED: 'No pudimos reconocer este dispositivo. Entra con tu contraseña.',
  PASSKEY_NOT_FOUND: 'Este dispositivo no está activado para entrar con huella o rostro. Entra con tu contraseña.',
  CHALLENGE_NOT_FOUND: 'La verificación venció. Inténtalo de nuevo.',
  FAILED_TO_VERIFY_REGISTRATION: 'No se pudo activar en este dispositivo. Inténtalo de nuevo.',
  YOU_ARE_NOT_ALLOWED_TO_REGISTER_THIS_PASSKEY: 'No se pudo activar en este dispositivo. Inténtalo de nuevo.',
  UNABLE_TO_CREATE_SESSION: 'No se pudo abrir la sesión. Inténtalo de nuevo.',
};

type AuthError = { code?: string; message?: string; status?: number } | null | undefined;

export function errorMessage(error: AuthError): string {
  if (!error) return GENERIC;
  // Los mensajes que escribe el propio panel (cuenta bloqueada, cuenta desactivada…) ya vienen en español.
  if (error.code?.startsWith('BLEND_') && error.message) return error.message;
  if (error.code && messages[error.code]) return messages[error.code];
  if (error.status === 429) return TOO_MANY;
  return GENERIC;
}

// La sesión del panel ya no existe (se cerró sola o desde otro dispositivo).
export const isSessionClosed = (error: AuthError) => !!error && (error.status === 401 || error.code === 'SESSION_EXPIRED' || error.code === 'FAILED_TO_GET_SESSION');
