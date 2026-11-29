import { getSettings } from '../settings/settings.service';
import { FALLBACK_STORE_ADDRESS } from './email.templates';

/**
 * The store's address, for the email header.
 *
 * WHY A HELPER
 * ------------
 * Every email template shows the store's address in its header, and all
 * of them need it to come from the same place — the admin's
 * `settings.contactAddress`, which is the same value the storefront
 * footer renders. Before this, the address was a hardcoded sentence
 * ("hand-filled in Dhaka") baked into the shared template layout, so no
 * admin could change it and it named the wrong city.
 *
 * THIS FUNCTION NEVER THROWS
 * --------------------------
 * Reading the settings document is a database round-trip on the critical
 * path of an order confirmation. If it fails — the database is down, the
 * settings row is malformed — the email must still go out. A customer
 * whose order was placed deserves the confirmation even if the header
 * has to fall back to the built-in address. So a failure returns the
 * fallback and logs nothing louder than a console warning.
 */
export async function getStoreAddress(): Promise<string> {
  try {
    const settings = await getSettings();
    const address = settings.contactAddress?.trim();
    return address || FALLBACK_STORE_ADDRESS;
  } catch (err) {
    console.error(
      '[email] Could not read the store address from settings; using the fallback:',
      err instanceof Error ? err.message : 'Unknown error'
    );
    return FALLBACK_STORE_ADDRESS;
  }
}
