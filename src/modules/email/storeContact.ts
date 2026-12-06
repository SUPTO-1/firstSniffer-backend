/**
 * The store's public contact EMAIL.
 *
 * WHY A SHARED CONSTANT
 * ---------------------
 * The address appears in several places that were each written separately:
 * the invoice header, the order-confirmation email, the admin new-order
 * alert and the storefront footer. They had drifted — the invoice still
 * printed an address the store no longer used, so an invoice handed to a
 * customer quoted a mailbox that nobody read.
 *
 * One constant means one place to change it.
 *
 * OVERRIDE
 * --------
 * `STORE_CONTACT_EMAIL` lets a deployment point the store at a different
 * mailbox without a code change. The default is the address the shop
 * actually uses.
 */

const DEFAULT_STORE_EMAIL = 'firstsniffer@gmail.com';

/**
 * The store's contact email, for anything printed for the customer.
 *
 * Always falls back to the built-in address — a missing env var must
 * never produce an invoice with a blank contact line.
 */
export function getStoreContactEmail(): string {
  const configured = process.env.STORE_CONTACT_EMAIL?.trim();
  return configured || DEFAULT_STORE_EMAIL;
}
