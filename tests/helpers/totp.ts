// Códigos de la "app autenticadora" para las pruebas del panel.
import * as OTPAuth from 'otpauth';

// Código TOTP de 6 dígitos para un secreto en base32 (el que muestra el panel al activar el 2FA).
export function totpCode(secret: string, stepsAhead = 0): string {
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret.replace(/\s+/g, '')), digits: 6, period: 30, algorithm: 'SHA1' });
  return totp.generate({ timestamp: Date.now() + stepsAhead * 30_000 });
}
