// Primera entrada del owner: el panel lo obliga a activar la verificación en dos pasos. Se hace por la
// interfaz real, se guarda el secreto de la "app autenticadora" en OWNER_TOTP y la sesión en OWNER_STATE.
// Si el entorno se reutiliza y el 2FA ya está activo, solo inicia sesión con código y regraba la sesión.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, test as setup } from '@playwright/test';
import { INITIAL_STOCK, OWNER, OWNER_STATE, OWNER_TOTP } from '../setup/env';
import { saveOwnerState, signIn } from '../helpers/admin';
import { db, sql } from '../helpers/db';
import { totpCode } from '../helpers/totp';

const savedSecret = (): string | null => {
  try {
    return (JSON.parse(readFileSync(OWNER_TOTP, 'utf8')) as { secret?: string }).secret || null;
  } catch {
    return null;
  }
};

setup('el owner entra, activa el 2FA y queda con la sesión guardada', async ({ page, context }) => {
  await db.clearRateLimits();
  await db.clearLoginGuard(OWNER.email);
  // El panel parte del inventario sembrado: las pruebas de API que corren antes dejan unidades vendidas.
  await sql`update variant set stock = ${INITIAL_STOCK} where track_stock`;
  const account = await db.userByEmail(OWNER.email);
  expect(account, 'el arranque crea la cuenta owner').toBeTruthy();
  expect(account!.role).toBe('owner');

  let secret = account!.two_factor_enabled ? savedSecret() : null;
  if (account!.two_factor_enabled && !secret) {
    // El 2FA quedó activo pero se perdió el archivo con el secreto: sin él no hay cómo entrar.
    // Se devuelve la cuenta al estado del arranque para activarlo otra vez (solo pasa en pruebas).
    await sql`delete from two_factor where user_id = ${account!.id}`;
    await sql`update "user" set two_factor_enabled = false where id = ${account!.id}`;
  }

  if (secret) {
    // Entorno reutilizado: contraseña + código.
    await sql`update two_factor set failed_verification_count = 0, locked_until = null where user_id = ${account!.id}`;
    await signIn(page, { ...OWNER, totpSecret: secret });
    await expect(page).toHaveURL(/\/admin\/?$/);
  } else {
    // Primera vez: con la contraseña sola no se ve el panel, solo la pantalla para activar el 2FA.
    await signIn(page, OWNER);
    await expect(page).toHaveURL(/\/admin\/seguridad\/activar\/?$/);
    await expect(page.getByRole('heading', { name: 'Activa la verificación en dos pasos' })).toBeVisible();

    await page.locator('#step-password input[name=password]').fill(OWNER.password);
    await page.locator('#step-password').getByRole('button', { name: 'Continuar' }).click();
    await expect(page.locator('#step-scan')).toBeVisible();
    await expect(page.locator('#qr svg')).toBeVisible();
    // La clave para escribir a mano es el secreto en base32 que usaría la app autenticadora.
    await expect(page.locator('#secret')).toHaveText(/^[A-Z2-7]{16,}$/);
    secret = (await page.locator('#secret').textContent())!.trim();

    await page.locator('#step-scan input[name=code]').fill(totpCode(secret));
    await page.locator('#step-scan').getByRole('button', { name: 'Activar' }).click();
    await expect(page.locator('#step-codes')).toBeVisible();
    await expect(page.getByText('la verificación en dos pasos quedó activada')).toBeVisible();
    const backupCodes = await page.locator('#codes li').allTextContents();
    expect(backupCodes).toHaveLength(10);
    writeFileSync(OWNER_TOTP, JSON.stringify({ secret, backupCodes }, null, 2));

    await page.getByRole('link', { name: 'Ya los guardé, ir al panel' }).click();
    await expect(page).toHaveURL(/\/admin\/?$/);
  }

  // Ya dentro del panel: saludo con el nombre y menú completo de owner.
  await expect(page.getByRole('heading', { level: 1 })).toContainText(`${OWNER.name.split(' ')[0]}.`);
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Usuarios' }).first()).toBeVisible();
  expect((await db.userByEmail(OWNER.email))!.two_factor_enabled).toBe(true);

  saveOwnerState(await context.storageState());
  expect(existsSync(OWNER_STATE)).toBe(true);
  expect(existsSync(OWNER_TOTP)).toBe(true);
});
