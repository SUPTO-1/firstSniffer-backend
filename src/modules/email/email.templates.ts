/**
 * HTML email templates.
 *
 * These are PURE functions — no I/O, no env access, no database. They take
 * plain data and return a string. That keeps them trivially unit-testable
 * and means a template bug can never take down an order flow.
 *
 * DESIGN NOTES
 * ------------
 * Email clients are hostile to modern CSS: no flexbox in Outlook, no CSS
 * variables, no `gap`, no media queries that reliably work. So the layout
 * is built from TABLE elements with inline styles — the only thing every
 * client (including Outlook 2016) renders predictably.
 *
 * The palette matches First Sniffer's storefront: near-black `#111111`,
 * warm off-white `#F5F5F5`, and the muted tan used in the product imagery.
 */

/* ------------------------------------------------------------------
 *  Shared primitives
 * ------------------------------------------------------------------ */

const BRAND = {
  ink: '#111111',
  muted: '#6B6B6B',
  line: '#EAEAEA',
  surface: '#F5F5F5',
  accent: '#A87544',
  success: '#0F7B4F',
  danger: '#B42318',
};

const STORE_NAME = 'First Sniffer';

/**
 * The store's address, used as the FALLBACK when the admin has not set one.
 *
 * WHY A FALLBACK AT ALL
 * ---------------------
 * The email header used to carry a hardcoded tagline — "hand-filled in
 * Dhaka" — which was wrong on two counts: the store is in Chattogram, and
 * the sentence was baked into the template so no admin could ever change
 * it. It now reads from `settings.contactAddress`, the same value the
 * storefront footer uses, so the email and the site always agree.
 *
 * This constant is only what shows when that setting is blank. It names
 * the store's real location, because a fallback that states the wrong city
 * is worse than no fallback at all.
 */
export const FALLBACK_STORE_ADDRESS =
  'Chashma Hill, East Nasirabad, Chittagong, Bangladesh';

/**
 * Escape a value for interpolation into HTML.
 *
 * Order data contains customer-supplied strings (names, addresses, coupon
 * codes, payment transaction ids). Without escaping, a customer could put
 * `<script>` in their name and have it land in an inbox. Every dynamic
 * value in every template goes through this.
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Format a number as Bangladeshi Taka. Whole taka, no decimals. */
export function formatBDT(amount: number | null | undefined): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '৳0';
  return `৳${Math.round(n).toLocaleString('en-BD')}`;
}

/** Format a date as `12 Oct 2026`. */
export function formatDate(value: Date | string | undefined | null): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/* ------------------------------------------------------------------
 *  Payment evidence labels
 * ------------------------------------------------------------------ */

/**
 * What the customer's payment reference is CALLED.
 *
 * A bank transfer is identified by a REFERENCE NUMBER, not a transaction
 * id — the money moves from a bank account, there is no sender mobile to
 * quote, and the bank stamps its own reference on the transfer. So the
 * label has to follow the payment method, or the customer is asked for a
 * "TrxID" that does not exist for a bank payment.
 *
 * Every method other than a bank transfer keeps the original wording.
 */
export function paymentReferenceLabel(
  paymentMethodType?: string | null
): string {
  return paymentMethodType === 'bank' ? 'Reference Number' : 'Transaction ID';
}

/**
 * The bottle (atomizer) an order line ships in, as an HTML line.
 *
 * The customer chose the bottle and paid a per-bottle add-on for it, so
 * the receipt says which one and what it cost. The values come from the
 * order's snapshot, so an admin renaming or re-pricing a bottle later
 * cannot rewrite an email that was already sent.
 *
 * Returns an EMPTY STRING for lines with no bottle — orders placed before
 * bottles were required simply have none to show.
 */
function atomizerLineHtml(
  atomizer: OrderEmailLine['atomizer']
): string {
  if (!atomizer) return '';
  const size = atomizer.size ? ` · ${atomizer.size}` : '';
  return `<p style="margin:2px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:11px; color:${BRAND.muted};">Bottle: ${escapeHtml(
    atomizer.name
  )}${escapeHtml(size)} (+${escapeHtml(formatBDT(atomizer.additionalPrice))})</p>`;
}

/**
 * Format a date AND time as `12 Oct 2026, 10:04 PM`.
 *
 * `formatDate` deliberately has no time component — the confirmation
 * email only says "Placed on 12 Oct 2026". The dispatch and
 * cancellation emails DO need the time, because "when did you ship
 * this?" is answered by the hour, not the day.
 *
 * TWELVE-HOUR, to match the storefront's timeline. `en-GB` alone
 * renders 24-hour time (`21:33`), which a customer reads as a score
 * or a decimal rather than a time of day. The meridiem marker is
 * upper-cased afterwards, because `en-GB` renders it lowercase and the
 * rest of the storefront uses upper-case for small labels.
 */
function formatDateTime(value: Date | string | undefined | null): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date
    .toLocaleString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    })
    .replace(/\s(am|pm)$/, (_match, marker: string) => ` ${marker.toUpperCase()}`);
}

/** The outer shell every template shares. */
function layout(options: {
  title: string;
  preheader: string;
  body: string;
  /**
   * The store's address, shown in the header.
   *
   * Passed in rather than read from a module constant so the caller can
   * supply the admin's `settings.contactAddress`. Blank falls back to
   * `FALLBACK_STORE_ADDRESS`.
   */
  storeAddress?: string | null;
  /**
   * WHY THE READER IS GETTING THIS EMAIL.
   *
   * The default line explains that the reader has an account or placed
   * an order — true for every customer-facing email, and false for the
   * store's own new-order alert, which is sent to the owner and is about
   * somebody else's order. So the reason is overridable.
   */
  footerReason?: string;
}): string {
  const storeAddress =
    options.storeAddress?.trim() || FALLBACK_STORE_ADDRESS;
  const footerReason =
    options.footerReason?.trim() ||
    `You are receiving this message because you have an account or placed an order with ${STORE_NAME}.`;

  return `<!DOCTYPE html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<title>${escapeHtml(options.title)}</title>
<!--[if mso]>
<noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
<![endif]-->
<style>
  body { margin: 0 !important; padding: 0 !important; width: 100% !important; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
  table { border-collapse: collapse !important; }
  img { border: 0; height: auto; line-height: 100%; outline: none; text-decoration: none; -ms-interpolation-mode: bicubic; }
  a { color: ${BRAND.ink}; }
  @media only screen and (max-width: 620px) {
    .fs-pad { padding-left: 20px !important; padding-right: 20px !important; }
    .fs-stack { display: block !important; width: 100% !important; max-width: 100% !important; }
    .fs-h1 { font-size: 24px !important; line-height: 30px !important; }
    .fs-code { font-size: 30px !important; letter-spacing: 8px !important; }
  }
</style>
</head>
<body style="margin:0; padding:0; background-color:#F5F5F5; -webkit-font-smoothing:antialiased;">
  <div style="display:none; font-size:1px; color:#F5F5F5; line-height:1px; max-height:0; max-width:0; opacity:0; overflow:hidden;">
    ${escapeHtml(options.preheader)}
  </div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F5F5F5;">
    <tr>
      <td align="center" style="padding:32px 12px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px; width:100%; background-color:#FFFFFF; border:1px solid ${BRAND.line}; border-radius:16px; overflow:hidden;">

          <!-- Header -->
          <tr>
            <td class="fs-pad" style="padding:28px 32px 20px; border-bottom:1px solid ${BRAND.line};">
              <p style="margin:0; font-family:Georgia,'Times New Roman',serif; font-size:11px; letter-spacing:4px; text-transform:uppercase; color:${BRAND.muted};">${STORE_NAME}</p>
              <p style="margin:8px 0 0; font-family:Georgia,'Times New Roman',serif; font-size:13px; color:${BRAND.muted};">${escapeHtml(storeAddress)}</p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td class="fs-pad" style="padding:32px;">
${options.body}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td class="fs-pad" style="padding:24px 32px 28px; background-color:${BRAND.surface}; border-top:1px solid ${BRAND.line};">
              <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:12px; line-height:18px; color:${BRAND.muted};">
                ${escapeHtml(footerReason)}
              </p>
              <p style="margin:10px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:12px; line-height:18px; color:${BRAND.muted};">
                Need help? Reply to this email or contact us through the store.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/** A heading + paragraph block. */
function heading(title: string): string {
  return `<h1 class="fs-h1" style="margin:0 0 12px; font-family:Georgia,'Times New Roman',serif; font-size:26px; line-height:34px; font-weight:normal; color:${BRAND.ink};">${escapeHtml(title)}</h1>`;
}

function paragraph(text: string): string {
  return `<p style="margin:0 0 16px; font-family:Arial,Helvetica,sans-serif; font-size:15px; line-height:24px; color:#333333;">${escapeHtml(text)}</p>`;
}

/** A small uppercase label, used above values. */
function label(text: string): string {
  return `<p style="margin:0 0 4px; font-family:Arial,Helvetica,sans-serif; font-size:10px; letter-spacing:2px; text-transform:uppercase; color:${BRAND.muted};">${escapeHtml(text)}</p>`;
}

/** A key/value row used in the summary tables. */
function row(cells: { label: string; value: string; strong?: boolean }[]): string {
  return `<tr>
${cells
  .map(
    (cell) => `      <td style="padding:10px 0; border-bottom:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${cell.strong ? BRAND.ink : '#333333'}; font-weight:${cell.strong ? 'bold' : 'normal'};">${escapeHtml(cell.label)}</td>
      <td align="right" style="padding:10px 0; border-bottom:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${BRAND.ink}; font-weight:${cell.strong ? 'bold' : 'normal'}; white-space:nowrap;">${escapeHtml(cell.value)}</td>`
  )
  .join('\n')}
  </tr>`;
}

/** A prominent call-to-action button. */
function button(href: string, text: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">
            <tr>
              <td align="center" bgcolor="${BRAND.ink}" style="border-radius:999px;">
                <a href="${escapeHtml(href)}" style="display:inline-block; padding:14px 34px; font-family:Arial,Helvetica,sans-serif; font-size:12px; letter-spacing:2px; text-transform:uppercase; font-weight:bold; color:#FFFFFF; text-decoration:none; border-radius:999px;">${escapeHtml(text)}</a>
              </td>
            </tr>
          </table>`;
}

/** A bordered information panel. */
function panel(inner: string, background = BRAND.surface): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${background}; border:1px solid ${BRAND.line}; border-radius:12px; margin:0 0 24px;">
            <tr><td style="padding:20px;">${inner}</td></tr>
          </table>`;
}

/**
 * Render a numeric code as a row of separate boxes.
 *
 * Every digit is a `<td>` inside ONE `<tr>`, so the boxes sit side by
 * side. (Joining the cells with a row-closing tag instead would break
 * each digit onto its own line and stack them vertically.)
 *
 * The horizontal gap comes from `padding` on each cell rather than
 * `border-spacing`, because `border-spacing` is unreliable in Outlook
 * and the table's own `cellpadding` is 0.
 */
function codeBoxes(code: string): string {
  const cells = code
    .split('')
    .map(
      (digit) =>
        `<td align="center" style="width:44px; height:52px; padding:0 3px; background-color:#FFFFFF; border:1px solid ${BRAND.line}; border-radius:8px; font-family:'Courier New',Courier,monospace; font-size:24px; line-height:28px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(digit)}</td>`
    )
    .join('');

  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
            <tr>${cells}</tr>
          </table>`;
}

/* ------------------------------------------------------------------
 *  OTP verification email
 * ------------------------------------------------------------------ */

export interface OtpEmailPayload {
  /** The customer's display name. */
  name: string;
  /** The PLAIN 6-digit code. Used only to build the email body. */
  otp: string;
  /** Minutes the code stays valid. */
  expiresInMinutes: number;
  /**
   * The store's address, shown in the email header.
   *
   * Optional: blank falls back to `FALLBACK_STORE_ADDRESS`.
   */
  storeAddress?: string | null;
}

/**
 * The registration verification email.
 *
 * The code is rendered as six separate characters so it is easy to read
 * aloud or type on a phone, which matters far more here than in most
 * flows — this is Bangladesh, where a large share of customers are on
 * mobile data.
 */
export function buildOtpEmail(payload: OtpEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const { name, otp, expiresInMinutes, storeAddress } = payload;

  const body = `${heading(`Verify your email`)}
${paragraph(`Hi ${name}, welcome to ${STORE_NAME}. Enter this code to finish creating your account.`)}
${codeBoxes(otp)}
${panel(
  `${label('This code expires in')}
   <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:15px; line-height:24px; color:${BRAND.ink};">${escapeHtml(
     String(expiresInMinutes)
   )} minutes. You can request a new code if it expires.</p>`
)}
${paragraph(
  'If you did not create a First Sniffer account, you can safely ignore this email — no account will be created.'
)}`;

  return {
    subject: `${STORE_NAME} — your verification code`,
    html: layout({
      title: 'Your verification code',
      preheader: `Your ${STORE_NAME} verification code is ${otp}. It expires in ${expiresInMinutes} minutes.`,
      body,
      storeAddress,
    }),
    text: [
      `Hi ${name},`,
      '',
      `Your ${STORE_NAME} verification code is: ${otp}`,
      '',
      `This code expires in ${expiresInMinutes} minutes.`,
      '',
      'If you did not create an account, you can safely ignore this email.',
    ].join('\n'),
  };
}

/* ------------------------------------------------------------------
 *  Order confirmation email
 * ------------------------------------------------------------------ */

export interface OrderEmailLine {
  name: string;
  size: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  /**
   * The bottle (atomizer) the line ships in, and what it was charged at.
   *
   * From the order's snapshot — so a later admin edit to a bottle's
   * name or price cannot rewrite an email that was already sent.
   * Optional: orders placed before bottles were required have none.
   */
  atomizer?: {
    name: string;
    size: string;
    additionalPrice: number;
  } | null;
}

export interface OrderEmailPayload {
  customerName: string;
  orderNumber: string;
  /**
   * The invoice number. Auto-minted with the order, so it is present on
   * every order — the customer sees it in the email and it names the
   * attached PDF.
   */
  invoiceNumber?: string | null;
  orderDate: Date | string;
  items: OrderEmailLine[];
  subtotal: number;
  discount: number;
  couponCode?: string | null;
  shippingCharge: number;
  total: number;
  /** Whether the selected method requires an advance payment. */
  advanceRequired: boolean;
  advancePercent: number;
  advanceAmount: number;
  remainingOnDelivery: number;
  /**
   * TRUE when the WHOLE amount is due up front — the "Pay Full Amount"
   * option. The heading says "full payment" instead of "0%", because a
   * 0% advance would read as "pay nothing now".
   */
  payFullAmount?: boolean;
  /** The advance option's label at order time. */
  advanceOptionName?: string | null;
  /** The advance option's description at order time. */
  advanceOptionDescription?: string | null;
  paymentMethodName?: string | null;
  /**
   * The payment method's TYPE at order time ('bkash' | 'bank' | ...).
   *
   * A bank transfer is identified by a REFERENCE NUMBER, not a TrxID, and
   * it has no sender mobile at all — so the label the customer reads has
   * to follow the method, not the field name.
   */
  paymentMethodType?: string | null;
  /** Admin-authored instructions for the selected payment method. */
  paymentInstructions?: string[];
  /** The payment method's account number (bKash/Nagad wallet). */
  paymentAccountNumber?: string | null;
  paymentAccountName?: string | null;
  /** Customer-submitted payment evidence. */
  senderMobile?: string | null;
  transactionId?: string | null;
  deliveryAddress: {
    name?: string | null;
    phone?: string | null;
    area?: string | null;
    district?: string | null;
    address?: string | null;
  };
  /** Secure tracking URL. */
  trackingUrl?: string | null;
  /**
   * The store's address, shown in the email header.
   *
   * Optional: blank falls back to `FALLBACK_STORE_ADDRESS`.
   */
  storeAddress?: string | null;
}

/**
 * The order confirmation email.
 *
 * Everything shown here is derived from the ORDER's immutable snapshot, not
 * from the live PaymentMethod configuration — so an order created under a
 * 30% advance rule keeps saying 30% even after the admin changes the
 * method to 20%.
 */
export function buildOrderConfirmationEmail(payload: OrderEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const p = payload;

  /* ----- Line items ----- */
  const itemRows = p.items
    .map(
      (item) => `<tr>
      <td style="padding:12px 0; border-bottom:1px solid ${BRAND.line};">
        <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:14px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(item.name)}</p>
        <p style="margin:2px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:12px; color:${BRAND.muted};">${escapeHtml(item.size)} · ${escapeHtml(item.quantity)} × ${escapeHtml(formatBDT(item.unitPrice))}</p>
        ${atomizerLineHtml(item.atomizer)}
      </td>
      <td align="right" valign="top" style="padding:12px 0; border-bottom:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${BRAND.ink}; white-space:nowrap;">${escapeHtml(formatBDT(item.totalPrice))}</td>
    </tr>`
    )
    .join('\n');

  /* ----- Totals ----- */
  const totalRows = [
    row([{ label: 'Subtotal', value: formatBDT(p.subtotal) }]),
    ...(p.discount > 0
      ? [
          row([
            {
              label: p.couponCode ? `Discount (${p.couponCode})` : 'Discount',
              value: `-${formatBDT(p.discount)}`,
            },
          ]),
        ]
      : []),
    row([{ label: 'Shipping', value: formatBDT(p.shippingCharge) }]),
    row([{ label: 'Total payable', value: formatBDT(p.total), strong: true }]),
  ].join('\n');

  /* ----- Payment block ----- */
  /**
   * The advance block.
   *
   * THREE BRANCHES
   *
   *   - "Pay Full Amount" — the whole total is due now. The heading says
   *     "Full payment required", NOT "Advance payment (0%)": a 0%
   *     advance would read as "pay nothing up front", which is the
   *     exact opposite of what the customer chose.
   *
   *   - A named advance option — the heading carries the option's name
   *     and its description, so the email still shows the customer what
   *     they read at checkout.
   *
   *   - No advance — everything on delivery.
   *
   * AND, FOR THE FIRST TWO, A SECOND AXIS: DID THE CUSTOMER ALREADY
   * PAY?
   *
   * A customer who typed a TrxID at checkout has ALREADY sent the
   * money. Telling them "Send this amount through the payment method
   * you selected" made them think they had to pay a second time — the
   * email was asking for money they had already sent, and the amount
   * quoted was the same one they had just paid.
   *
   * So when a TrxID is present the block switches to "we are checking
   * it" and NEVER tells them to pay again. The remaining-on-delivery
   * line stays, because that is genuinely still owing — but it is
   * labelled as what happens LATER, not as a demand.
   *
   * The "if it did not go through" fallback is the safety net: if the
   * TrxID turns out to be wrong or the money never arrived, the
   * customer still has the account number and the amount in front of
   * them, so they can send it without needing to ask us.
   */
  const advanceHeading = p.payFullAmount
    ? 'Full payment required'
    : p.advanceOptionName
      ? `Advance payment — ${p.advanceOptionName}`
      : `Advance payment (${p.advancePercent}%)`;

  const advanceDescription = p.advanceOptionDescription
    ? `<p style="margin:0 0 12px; font-family:Arial,Helvetica,sans-serif; font-size:13px; line-height:21px; color:${BRAND.muted};">${escapeHtml(p.advanceOptionDescription)}</p>`
    : '';

  /**
   * TRUE when the customer already submitted payment evidence at
   * checkout, so they have (claimed to have) paid.
   */
  const alreadyPaid = Boolean(p.transactionId && String(p.transactionId).trim());

  /**
   * WHEN THEY HAVE ALREADY PAID, THE HEADING IS A STATUS, NOT A DEMAND.
   *
   * "ADVANCE PAYMENT — 30% Advance (30%)" is an instruction to go and
   * pay. Repeating it above "you do not need to pay this again" makes
   * the email contradict itself, and the customer reads the heading
   * first. So in the already-paid case the panel is titled
   * "Advance payment received" and the option's own description
   * ("Pay 30% now, rest on delivery") is DROPPED — it describes an
   * action that has already happened.
   */
  const advanceHeadingText = alreadyPaid
    ? p.payFullAmount
      ? 'Full payment received'
      : 'Advance payment received'
    : advanceHeading;

  const advanceDescriptionText = alreadyPaid ? '' : advanceDescription;

  const advanceBlock = p.advanceRequired
    ? panel(
        `${label(advanceHeadingText)}
         <p style="margin:0 0 12px; font-family:Arial,Helvetica,sans-serif; font-size:20px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(formatBDT(p.advanceAmount))}</p>
         ${advanceDescriptionText}
         ${
           alreadyPaid
             ? `<p style="margin:0 0 12px; font-family:Arial,Helvetica,sans-serif; font-size:14px; line-height:22px; color:#333333;">We have received your payment details and our team is verifying them now. <strong>You do not need to pay this again</strong> — we will confirm by email once the payment is verified.</p>`
             : `<p style="margin:0 0 12px; font-family:Arial,Helvetica,sans-serif; font-size:14px; line-height:22px; color:#333333;">Send this amount through the payment method you selected, then submit the sender mobile number and transaction ID so we can verify it.</p>`
         }
         <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
           <tr>
             <td style="padding:8px 0; border-top:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">${p.payFullAmount ? 'Due on delivery' : 'Remaining on delivery'}</td>
             <td align="right" style="padding:8px 0; border-top:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:15px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(formatBDT(p.remainingOnDelivery))}</td>
           </tr>
         </table>
         ${
           alreadyPaid
             ? `<p style="margin:8px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; line-height:21px; color:${BRAND.muted};">${
                 p.payFullAmount
                   ? 'Nothing further is due on delivery.'
                   : 'This balance is collected when your order is delivered.'
             }</p>`
             : ''
         }`
      )
    : panel(
        `${label('Payment on delivery')}
         <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:18px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(formatBDT(p.total))}</p>
         <p style="margin:8px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; line-height:21px; color:${BRAND.muted};">No advance payment is required. Please pay the full amount when your order arrives.</p>`
      );

  /* ----- The account the customer sends money to ----- */
  /**
   * WHEN THE CUSTOMER HAS ALREADY PAID, THIS IS NOT A DEMAND — it is a
   * safety net. The heading changes from "Send payment to" to
   * "If your payment did not go through" so the account number is
   * still in front of them without telling them to pay a second time.
   */
  const accountBlock =
    p.paymentMethodName && (p.paymentAccountNumber || p.paymentInstructions?.length)
      ? panel(
          `${label(alreadyPaid ? 'If your payment did not go through' : 'Send payment to')}
           ${
             alreadyPaid
               ? `<p style="margin:0 0 12px; font-family:Arial,Helvetica,sans-serif; font-size:13px; line-height:21px; color:${BRAND.muted};">If the payment we received is not showing on your side, reply to this email and we will check it — or you can send the amount below to the same account.</p>`
               : ''
           }
           <p style="margin:0 0 4px; font-family:Georgia,'Times New Roman',serif; font-size:18px; color:${BRAND.ink};">${escapeHtml(p.paymentMethodName)}</p>
           ${p.paymentAccountNumber ? `<p style="margin:0; font-family:'Courier New',Courier,monospace; font-size:16px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(p.paymentAccountNumber)}</p>` : ''}
           ${p.paymentAccountName ? `<p style="margin:4px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">${escapeHtml(p.paymentAccountName)}</p>` : ''}
           ${
             p.paymentInstructions?.length
               ? `<ol style="margin:12px 0 0; padding-left:18px; font-family:Arial,Helvetica,sans-serif; font-size:13px; line-height:21px; color:#333333;">
                   ${p.paymentInstructions
                     .map((line) => `<li>${escapeHtml(line)}</li>`)
                     .join('')}
                 </ol>`
               : ''
           }`
        )
      : '';

  /* ----- The customer's own submitted evidence ----- */
  const evidenceBlock =
    p.senderMobile || p.transactionId
      ? panel(
          `${label(alreadyPaid ? 'Payment details you submitted' : 'Your payment details')}
           <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
             ${
               p.senderMobile
                 ? `<tr><td style="padding:6px 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Sender mobile</td><td align="right" style="padding:6px 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.ink};">${escapeHtml(p.senderMobile)}</td></tr>`
                 : ''
             }
             ${
               p.transactionId
                 ? `<tr><td style="padding:6px 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">${escapeHtml(
                     paymentReferenceLabel(p.paymentMethodType)
                   )}</td><td align="right" style="padding:6px 0; font-family:'Courier New',Courier,monospace; font-size:13px; color:${BRAND.ink};">${escapeHtml(p.transactionId)}</td></tr>`
                 : ''
             }
           </table>`
        )
      : '';

  /* ----- Delivery address ----- */
  const addressLines = [
    p.deliveryAddress.name,
    p.deliveryAddress.address,
    [p.deliveryAddress.area, p.deliveryAddress.district].filter(Boolean).join(', '),
    p.deliveryAddress.phone,
  ].filter(Boolean) as string[];

  const addressBlock = panel(
    `${label('Delivery address')}
     ${addressLines
       .map(
         (line, index) =>
           `<p style="margin:${index === 0 ? '0' : '2px'} 0 0; font-family:Arial,Helvetica,sans-serif; font-size:14px; line-height:22px; color:${index === 0 ? BRAND.ink : '#333333'};${index === 0 ? ' font-weight:bold;' : ''}">${escapeHtml(line)}</p>`
       )
       .join('')}`
  );

  const trackingCta = p.trackingUrl
    ? `${button(p.trackingUrl, 'Track your order')}
       <p style="margin:0 0 24px; font-family:Arial,Helvetica,sans-serif; font-size:12px; line-height:19px; color:${BRAND.muted}; word-break:break-all;">If the button does not work, copy this link:<br><a href="${escapeHtml(p.trackingUrl)}" style="color:${BRAND.ink};">${escapeHtml(p.trackingUrl)}</a></p>`
    : '';

  const body = `${heading(`Thank you, ${p.customerName}`)}
${paragraph(
  `We have received your order. We will verify the payment and get your parcel moving — you can track it any time using the link below.`
)}
${panel(
  `${label('Order number')}
   <p style="margin:0; font-family:'Courier New',Courier,monospace; font-size:20px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(p.orderNumber)}</p>
   <p style="margin:6px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Placed on ${escapeHtml(formatDate(p.orderDate))}</p>`
)}
${trackingCta}
${label('Your items')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">
  ${itemRows || `<tr><td style="padding:12px 0; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${BRAND.muted};">No items.</td></tr>`}
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
  ${totalRows}
</table>
${advanceBlock}
${accountBlock}
${evidenceBlock}
${addressBlock}
${
  p.invoiceNumber
    ? paragraph(
        `Your invoice ${p.invoiceNumber} is attached to this email as a PDF.`
      )
    : ''
}
${paragraph(
  'If anything looks wrong, reply to this email and we will sort it out before dispatch.'
)}`;

  const text = [
    `Thank you, ${p.customerName}.`,
    '',
    `Your order ${p.orderNumber} has been received.`,
    `Placed on ${formatDate(p.orderDate)}.`,
    '',
    'YOUR ITEMS',
    ...p.items.flatMap((item) => [
      `- ${item.name} (${item.size}) x${item.quantity} — ${formatBDT(item.totalPrice)}`,
      ...(item.atomizer
        ? [
            `  Bottle: ${item.atomizer.name}${item.atomizer.size ? ` · ${item.atomizer.size}` : ''} (+${formatBDT(item.atomizer.additionalPrice)})`,
          ]
        : []),
    ]),
    '',
    `Subtotal: ${formatBDT(p.subtotal)}`,
    ...(p.discount > 0
      ? [`Discount${p.couponCode ? ` (${p.couponCode})` : ''}: -${formatBDT(p.discount)}`]
      : []),
    `Shipping: ${formatBDT(p.shippingCharge)}`,
    `Total payable: ${formatBDT(p.total)}`,
    '',
    p.advanceRequired
      ? [
          alreadyPaid
            ? p.payFullAmount
              ? `FULL PAYMENT RECEIVED: ${formatBDT(p.advanceAmount)}`
              : `ADVANCE PAYMENT RECEIVED: ${formatBDT(p.advanceAmount)}`
            : p.payFullAmount
              ? `FULL PAYMENT REQUIRED: ${formatBDT(p.advanceAmount)}`
              : p.advanceOptionName
                ? `ADVANCE PAYMENT — ${p.advanceOptionName} (${p.advancePercent}%): ${formatBDT(p.advanceAmount)}`
                : `ADVANCE PAYMENT (${p.advancePercent}%): ${formatBDT(p.advanceAmount)}`,
          ...(!alreadyPaid && p.advanceOptionDescription ? [p.advanceOptionDescription] : []),
          ...(alreadyPaid
            ? [
                'We have received your payment details and our team is verifying them now.',
                'You do not need to pay this again — we will confirm by email once the payment is verified.',
              ]
            : [
                'Send this amount through the payment method you selected, then submit the sender mobile number and transaction ID so we can verify it.',
              ]),
          `${p.payFullAmount ? 'Due on delivery' : 'Remaining on delivery'}: ${formatBDT(p.remainingOnDelivery)}`,
          ...(alreadyPaid
            ? [
                p.payFullAmount
                  ? 'Nothing further is due on delivery.'
                  : 'This balance is collected when your order is delivered.',
              ]
            : []),
        ].join('\n')
      : `PAYMENT ON DELIVERY: ${formatBDT(p.total)}`,
    ...(p.paymentMethodName
      ? [
          '',
          alreadyPaid
            ? `IF YOUR PAYMENT DID NOT GO THROUGH — ${p.paymentMethodName}`
            : `SEND PAYMENT TO — ${p.paymentMethodName}`,
          ...(alreadyPaid
            ? [
                'If the payment we received is not showing on your side, reply to this email and we will check it — or you can send the amount below to the same account.',
              ]
            : []),
          ...(p.paymentAccountNumber ? [`Account: ${p.paymentAccountNumber}`] : []),
          ...(p.paymentAccountName ? [`Name: ${p.paymentAccountName}`] : []),
          ...(p.paymentInstructions?.length
            ? ['', ...p.paymentInstructions.map((line, i) => `${i + 1}. ${line}`)]
            : []),
        ]
      : []),
    ...(p.senderMobile || p.transactionId
      ? [
          '',
          'YOUR PAYMENT DETAILS',
          ...(p.senderMobile ? [`Sender mobile: ${p.senderMobile}`] : []),
          ...(p.transactionId
            ? [`${paymentReferenceLabel(p.paymentMethodType)}: ${p.transactionId}`]
            : []),
        ]
      : []),
    '',
    'DELIVERY ADDRESS',
    ...addressLines.map((line) => `- ${line}`),
    ...(p.invoiceNumber
      ? ['', `Your invoice ${p.invoiceNumber} is attached to this email as a PDF.`]
      : []),
    ...(p.trackingUrl ? ['', `TRACK YOUR ORDER: ${p.trackingUrl}`] : []),
  ].join('\n');

  return {
    subject: `Your ${STORE_NAME} order ${p.orderNumber} is confirmed`,
    html: layout({
      title: `Order ${p.orderNumber} confirmed`,
      preheader: `Order ${p.orderNumber} confirmed — total ${formatBDT(p.total)}.`,
      body,
      storeAddress: p.storeAddress,
    }),
    text,
  };
}

/* ------------------------------------------------------------------
 *  New-order notification (to the store owner)
 * ------------------------------------------------------------------ */

export interface AdminNewOrderEmailPayload {
  /** The order number, e.g. `FS-2026-000148`. */
  orderNumber: string;
  /** The invoice number, when the order has one. */
  invoiceNumber?: string | null;
  /** When the order was placed. */
  orderDate: Date | string;
  /** Who placed it — the customer's name. */
  customerName: string;
  /** The customer's phone number, so the admin can call them quickly. */
  customerPhone?: string | null;
  /** The customer's email address. */
  customerEmail?: string | null;
  /** Whether this was a guest checkout or a registered account. */
  isGuest: boolean;
  /** The order's lines. */
  items: OrderEmailLine[];
  subtotal: number;
  discount: number;
  couponCode?: string | null;
  shippingCharge: number;
  total: number;
  /** The payment method the customer chose. */
  paymentMethodName?: string | null;
  /**
   * The payment method's TYPE at order time ('bkash' | 'bank' | ...).
   *
   * A bank transfer is identified by a REFERENCE NUMBER, not a TrxID, and
   * it has no sender mobile at all — so the label the admin reads has to
   * follow the method, not the field name.
   */
  paymentMethodType?: string | null;
  /** Whether an advance is due now. */
  advanceRequired: boolean;
  advancePercent: number;
  advanceAmount: number;
  remainingOnDelivery: number;
  /** TRUE when the whole amount is due up front (the "Pay Full Amount" option). */
  payFullAmount?: boolean;
  /** The advance option's label at order time. */
  advanceOptionName?: string | null;
  /** The customer's submitted payment evidence. */
  senderMobile?: string | null;
  transactionId?: string | null;
  /** Where it is going. */
  deliveryAddress: {
    name?: string | null;
    phone?: string | null;
    area?: string | null;
    district?: string | null;
    address?: string | null;
  };
  /** A link to the order in the admin dashboard. */
  adminOrderUrl?: string | null;
  /** The store's address, shown in the email header. */
  storeAddress?: string | null;
}

/**
 * THE NEW-ORDER NOTIFICATION — THE "ATTENTION" EMAIL TO THE STORE.
 *
 * WHY THIS EXISTS
 * ---------------
 * The customer gets a confirmation; the shop owner got nothing. So a new
 * order only surfaced when the owner happened to open the dashboard —
 * which on a quiet afternoon means a customer waits hours for a reply
 * about their payment, and on a busy one it is missed entirely.
 *
 * This email is the shop's alarm bell: one message per order, saying
 * what was ordered, who ordered it, how much is due now, and where it is
 * going.
 *
 * WHAT IT DELIBERATELY DOES NOT CONTAIN
 * -------------------------------------
 * The full customer address is shown, because the owner has to deliver
 * the parcel and needs the address. Nothing else about the customer is
 * included beyond what the order itself records — this is a fulfilment
 * notice, not a marketing list.
 */
export function buildAdminNewOrderEmail(payload: AdminNewOrderEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const p = payload;

  /* ----- Line items ----- */
  const itemRows = p.items
    .map(
      (item) => `<tr>
      <td style="padding:12px 0; border-bottom:1px solid ${BRAND.line};">
        <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:14px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(item.name)}</p>
        <p style="margin:2px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:12px; color:${BRAND.muted};">${escapeHtml(item.size)} · ${escapeHtml(item.quantity)} × ${escapeHtml(formatBDT(item.unitPrice))}</p>
        ${atomizerLineHtml(item.atomizer)}
      </td>
      <td align="right" valign="top" style="padding:12px 0; border-bottom:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${BRAND.ink}; white-space:nowrap;">${escapeHtml(formatBDT(item.totalPrice))}</td>
    </tr>`
    )
    .join('\n');

  /* ----- Totals ----- */
  const totalRows = [
    row([{ label: 'Subtotal', value: formatBDT(p.subtotal) }]),
    ...(p.discount > 0
      ? [
          row([
            {
              label: p.couponCode ? `Discount (${p.couponCode})` : 'Discount',
              value: `-${formatBDT(p.discount)}`,
            },
          ]),
        ]
      : []),
    row([{ label: 'Shipping', value: formatBDT(p.shippingCharge) }]),
    row([{ label: 'Total payable', value: formatBDT(p.total), strong: true }]),
  ].join('\n');

  /* ----- What is due NOW ----- */
  const dueHeading = p.payFullAmount
    ? 'Full amount due now'
    : p.advanceOptionName
      ? `Advance due now — ${p.advanceOptionName}`
      : `Advance due now (${p.advancePercent}%)`;

  const paymentBlock = p.advanceRequired
    ? panel(
        `${label(dueHeading)}
         <p style="margin:0 0 12px; font-family:Arial,Helvetica,sans-serif; font-size:20px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(formatBDT(p.advanceAmount))}</p>
         <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
           <tr>
             <td style="padding:8px 0; border-top:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Remaining on delivery</td>
             <td align="right" style="padding:8px 0; border-top:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:15px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(formatBDT(p.remainingOnDelivery))}</td>
           </tr>
         </table>`
      )
    : panel(
        `${label('Payment on delivery')}
         <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:18px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(formatBDT(p.total))}</p>
         <p style="margin:8px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; line-height:21px; color:${BRAND.muted};">No advance was taken. The full amount is due when the parcel arrives.</p>`
      );

  /* ----- The customer's submitted payment evidence ----- */
  const evidenceBlock =
    p.senderMobile || p.transactionId
      ? panel(
          `${label('Payment evidence to verify')}
           <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
             ${
               p.senderMobile
                 ? `<tr><td style="padding:6px 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Sender mobile</td><td align="right" style="padding:6px 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.ink};">${escapeHtml(p.senderMobile)}</td></tr>`
                 : ''
             }
             ${
               p.transactionId
                 ? `<tr><td style="padding:6px 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">${escapeHtml(
                     paymentReferenceLabel(p.paymentMethodType)
                   )}</td><td align="right" style="padding:6px 0; font-family:'Courier New',Courier,monospace; font-size:13px; color:${BRAND.ink};">${escapeHtml(p.transactionId)}</td></tr>`
                 : ''
             }
           </table>`
        )
      : '';

  /* ----- Delivery address ----- */
  const addressLines = [
    p.deliveryAddress.name,
    p.deliveryAddress.address,
    [p.deliveryAddress.area, p.deliveryAddress.district].filter(Boolean).join(', '),
    p.deliveryAddress.phone,
  ].filter(Boolean) as string[];

  const addressBlock = panel(
    `${label('Deliver to')}
     ${addressLines
       .map(
         (line, index) =>
           `<p style="margin:${index === 0 ? '0' : '2px'} 0 0; font-family:Arial,Helvetica,sans-serif; font-size:14px; line-height:22px; color:${index === 0 ? BRAND.ink : '#333333'};${index === 0 ? ' font-weight:bold;' : ''}">${escapeHtml(line)}</p>`
       )
       .join('')}`
  );

  const cta = p.adminOrderUrl
    ? button(p.adminOrderUrl, 'Open this order')
    : '';

  const body = `${heading('New order received')}
${paragraph(
  `A new order has come in and needs your attention. Order ${p.orderNumber} was placed on ${formatDate(p.orderDate)}.`
)}
${panel(
  `${label('Order number')}
   <p style="margin:0; font-family:'Courier New',Courier,monospace; font-size:20px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(p.orderNumber)}</p>
   ${p.invoiceNumber ? `<p style="margin:6px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Invoice ${escapeHtml(p.invoiceNumber)}</p>` : ''}`
)}
${panel(
  `${label('Customer')}
   <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:15px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(p.customerName)}</p>
   <p style="margin:4px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">${escapeHtml(p.isGuest ? 'Guest checkout' : 'Registered customer')}</p>
   ${p.customerPhone ? `<p style="margin:4px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Phone: ${escapeHtml(p.customerPhone)}</p>` : ''}
   ${p.customerEmail ? `<p style="margin:4px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Email: ${escapeHtml(p.customerEmail)}</p>` : ''}`
)}
${cta}
${label('Items')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">
  ${itemRows || `<tr><td style="padding:12px 0; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${BRAND.muted};">No items.</td></tr>`}
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
  ${totalRows}
</table>
${p.paymentMethodName ? panel(`${label('Payment method')}<p style="margin:0; font-family:Georgia,'Times New Roman',serif; font-size:18px; color:${BRAND.ink};">${escapeHtml(p.paymentMethodName)}</p>`) : ''}
${paymentBlock}
${evidenceBlock}
${addressBlock}`;

  const text = [
    'NEW ORDER — needs your attention.',
    '',
    `Order ${p.orderNumber}${p.invoiceNumber ? ` (invoice ${p.invoiceNumber})` : ''}`,
    `Placed on ${formatDate(p.orderDate)}.`,
    '',
    'CUSTOMER',
    `- ${p.customerName} (${p.isGuest ? 'Guest checkout' : 'Registered customer'})`,
    ...(p.customerPhone ? [`- Phone: ${p.customerPhone}`] : []),
    ...(p.customerEmail ? [`- Email: ${p.customerEmail}`] : []),
    '',
    'ITEMS',
    ...p.items.flatMap((item) => [
      `- ${item.name} (${item.size}) x${item.quantity} — ${formatBDT(item.totalPrice)}`,
      ...(item.atomizer
        ? [
            `  Bottle: ${item.atomizer.name}${item.atomizer.size ? ` · ${item.atomizer.size}` : ''} (+${formatBDT(item.atomizer.additionalPrice)})`,
          ]
        : []),
    ]),
    '',
    `Subtotal: ${formatBDT(p.subtotal)}`,
    ...(p.discount > 0
      ? [`Discount${p.couponCode ? ` (${p.couponCode})` : ''}: -${formatBDT(p.discount)}`]
      : []),
    `Shipping: ${formatBDT(p.shippingCharge)}`,
    `Total payable: ${formatBDT(p.total)}`,
    ...(p.paymentMethodName ? ['', `PAYMENT METHOD: ${p.paymentMethodName}`] : []),
    '',
    p.advanceRequired
      ? [
          p.payFullAmount
            ? `FULL AMOUNT DUE NOW: ${formatBDT(p.advanceAmount)}`
            : p.advanceOptionName
              ? `ADVANCE DUE NOW — ${p.advanceOptionName} (${p.advancePercent}%): ${formatBDT(p.advanceAmount)}`
              : `ADVANCE DUE NOW (${p.advancePercent}%): ${formatBDT(p.advanceAmount)}`,
          `Remaining on delivery: ${formatBDT(p.remainingOnDelivery)}`,
        ].join('\n')
      : `PAYMENT ON DELIVERY: ${formatBDT(p.total)}`,
    ...(p.senderMobile || p.transactionId
      ? [
          '',
          'PAYMENT EVIDENCE TO VERIFY',
          ...(p.senderMobile ? [`Sender mobile: ${p.senderMobile}`] : []),
          ...(p.transactionId
            ? [`${paymentReferenceLabel(p.paymentMethodType)}: ${p.transactionId}`]
            : []),
        ]
      : []),
    '',
    'DELIVER TO',
    ...addressLines.map((line) => `- ${line}`),
    ...(p.adminOrderUrl ? ['', `OPEN THIS ORDER: ${p.adminOrderUrl}`] : []),
  ].join('\n');

  return {
    subject: `New order ${p.orderNumber} — ${formatBDT(p.total)}`,
    html: layout({
      title: `New order ${p.orderNumber}`,
      preheader: `New order ${p.orderNumber} — total ${formatBDT(p.total)}.`,
      body,
      storeAddress: p.storeAddress,
      /* The default footer line explains that the reader placed an
       * order — true for a customer, false for the shop owner, who is
       * being told about somebody ELSE's order. */
      footerReason: `You are receiving this message because a new order was placed on the ${STORE_NAME} store.`,
    }),
    text,
  };
}

/* ------------------------------------------------------------------
 *  Order dispatch + cancellation emails
 * ------------------------------------------------------------------ */

export interface OrderStatusEmailPayload {
  customerName: string;
  orderNumber: string;
  /** When the order was placed. */
  orderDate: Date | string;
  /** The line items — the same shape as the confirmation email. */
  items: OrderEmailLine[];
  /** The order total. */
  total: number;
  /** The delivery address block. */
  deliveryAddress: {
    name?: string | null;
    phone?: string | null;
    area?: string | null;
    district?: string | null;
    address?: string | null;
  };
  /** Secure tracking URL. */
  trackingUrl?: string | null;
  /**
   * The admin's stated reason for the cancellation. Optional — the
   * admin may cancel without typing one.
   */
  reason?: string | null;
  /** How much the customer actually paid. */
  paidAmount?: number;
  /** The order's payment state at the time of the cancellation. */
  paymentStatus?: string | null;
  /**
   * The store's address, shown in the email header.
   *
   * Optional: blank falls back to `FALLBACK_STORE_ADDRESS`.
   */
  storeAddress?: string | null;
}

/**
 * The line-item table, shared by both status emails.
 *
 * Identical in shape to the confirmation email's item rows, so the
 * customer's inbox reads as one continuous set of documents.
 */
function statusEmailItemRows(items: OrderEmailLine[]): string {
  return items
    .map(
      (item) => `<tr>
      <td style="padding:12px 0; border-bottom:1px solid ${BRAND.line};">
        <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:14px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(item.name)}</p>
        <p style="margin:2px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:12px; color:${BRAND.muted};">${escapeHtml(item.size)} · ${escapeHtml(item.quantity)} × ${escapeHtml(formatBDT(item.unitPrice))}</p>
        ${atomizerLineHtml(item.atomizer)}
      </td>
      <td align="right" valign="top" style="padding:12px 0; border-bottom:1px solid ${BRAND.line}; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${BRAND.ink}; white-space:nowrap;">${escapeHtml(formatBDT(item.totalPrice))}</td>
    </tr>`
    )
    .join('\n');
}

/**
 * The delivery-address panel, shared by both status emails.
 */
function statusEmailAddressBlock(
  deliveryAddress: OrderStatusEmailPayload['deliveryAddress']
): string {
  const lines = [
    deliveryAddress.name,
    deliveryAddress.address,
    [deliveryAddress.area, deliveryAddress.district].filter(Boolean).join(', '),
    deliveryAddress.phone,
  ].filter(Boolean) as string[];

  return panel(
    `${label('Delivering to')}
     ${lines
       .map(
         (line, index) =>
           `<p style="margin:${index === 0 ? '0' : '2px'} 0 0; font-family:Arial,Helvetica,sans-serif; font-size:14px; line-height:22px; color:${index === 0 ? BRAND.ink : '#333333'};${index === 0 ? ' font-weight:bold;' : ''}">${escapeHtml(line)}</p>`
       )
       .join('')}`
  );
}

/**
 * The tracking button plus its raw-link fallback.
 *
 * Exactly as the confirmation email does it — the button is the
 * obvious path, and the plain link underneath is what makes the email
 * usable in a client that strips buttons.
 */
function statusEmailTrackingCta(trackingUrl: string | null | undefined): string {
  if (!trackingUrl) return '';
  return `${button(trackingUrl, 'Track your order')}
       <p style="margin:0 0 24px; font-family:Arial,Helvetica,sans-serif; font-size:12px; line-height:19px; color:${BRAND.muted}; word-break:break-all;">If the button does not work, copy this link:<br><a href="${escapeHtml(trackingUrl)}" style="color:${BRAND.ink};">${escapeHtml(trackingUrl)}</a></p>`;
}

/**
 * The dispatch email.
 *
 * Sent when an admin moves the order to `shipped`. It answers the
 * three questions a customer actually has at that moment: is it really
 * on its way, where is it going, and what am I paying on delivery (if
 * anything).
 */
export function buildOrderShippedEmail(payload: OrderStatusEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const p = payload;

  const itemRows = statusEmailItemRows(p.items);
  const addressBlock = statusEmailAddressBlock(p.deliveryAddress);
  const trackingCta = statusEmailTrackingCta(p.trackingUrl);

  const body = `${heading('Your order is on its way')}
${paragraph(
  `Good news, ${p.customerName} — your order has been handed over to the courier and is heading to you.`
)}
${panel(
  `${label('Order number')}
   <p style="margin:0; font-family:'Courier New',Courier,monospace; font-size:20px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(p.orderNumber)}</p>
   <p style="margin:6px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Shipped on ${escapeHtml(formatDateTime(p.orderDate))}</p>
   <p style="margin:6px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Order total ${escapeHtml(formatBDT(p.total))}</p>`
)}
${trackingCta}
${label('Your items')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">
  ${itemRows || `<tr><td style="padding:12px 0; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${BRAND.muted};">No items.</td></tr>`}
</table>
${addressBlock}
${paragraph(
  'Keep the parcel safe until it reaches you, and pay the remaining amount to the delivery agent if one is due.'
)}`;

  const text = [
    `Good news, ${p.customerName}.`,
    '',
    `Your order ${p.orderNumber} is on its way.`,
    `Shipped on ${formatDateTime(p.orderDate)}.`,
    `Order total: ${formatBDT(p.total)}`,
    '',
    'YOUR ITEMS',
    ...p.items.flatMap((item) => [
      `- ${item.name} (${item.size}) x${item.quantity} — ${formatBDT(item.totalPrice)}`,
      ...(item.atomizer
        ? [
            `  Bottle: ${item.atomizer.name}${item.atomizer.size ? ` · ${item.atomizer.size}` : ''} (+${formatBDT(item.atomizer.additionalPrice)})`,
          ]
        : []),
    ]),
    '',
    'DELIVERING TO',
    ...[
      p.deliveryAddress.name,
      p.deliveryAddress.address,
      [p.deliveryAddress.area, p.deliveryAddress.district]
        .filter(Boolean)
        .join(', '),
      p.deliveryAddress.phone,
    ]
      .filter(Boolean)
      .map((line) => `- ${line}`),
    ...(p.trackingUrl ? ['', `TRACK YOUR ORDER: ${p.trackingUrl}`] : []),
  ].join('\n');

  return {
    subject: `${STORE_NAME} — your order ${p.orderNumber} is on its way`,
    html: layout({
      title: `Order ${p.orderNumber} on its way`,
      preheader: `Order ${p.orderNumber} has shipped — total ${formatBDT(p.total)}.`,
      body,
      storeAddress: p.storeAddress,
    }),
    text,
  };
}

/**
 * The cancellation email.
 *
 * Sent when an admin moves the order to `cancelled`. It has to answer
 * two questions, in this order: WHY was it cancelled, and WHAT HAPPENS
 * TO MY MONEY.
 *
 * The payment wording is DERIVED from the order's own numbers, never
 * hardcoded — the email must never claim a refund that has not
 * happened, and must never claim a payment that was never made.
 *
 * NOTE: the cancel path does NOT change `paymentStatus`. That is a
 * separate admin action (`PATCH /:id/payment-status`). So this template
 * describes what the shop WILL do with the money, and only says "has
 * been refunded" when `paymentStatus` actually says so.
 */
export function buildOrderCancelledEmail(payload: OrderStatusEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const p = payload;
  const paid = Number(p.paidAmount ?? 0);
  const refunded = p.paymentStatus === 'refunded';

  const paymentText = refunded
    ? `We have already refunded ${formatBDT(paid)} to your original payment method. It may take a few business days to appear on your statement.`
    : paid > 0
      ? `We received ${formatBDT(paid)} for this order and it will be refunded to your original payment method within hours.`
      : `No payment was received for this order, so there is nothing to refund.`;

  const paymentBlock = panel(
    `${label('Your payment')}
     <p style="margin:0 0 8px; font-family:Arial,Helvetica,sans-serif; font-size:15px; line-height:24px; color:${BRAND.ink}; font-weight:bold;">${escapeHtml(formatBDT(paid))}</p>
     <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:14px; line-height:22px; color:#333333;">${escapeHtml(paymentText)}</p>`
  );

  const reasonBlock = p.reason
    ? panel(
        `${label('Reason')}
         <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:15px; line-height:24px; color:#333333;">${escapeHtml(p.reason)}</p>`
      )
    : '';

  const itemRows = statusEmailItemRows(p.items);

  const body = `${heading('Your order has been cancelled')}
${paragraph(
  `We are sorry, ${p.customerName} — order ${p.orderNumber} has been cancelled and will not be dispatched.`
)}
${panel(
  `${label('Order number')}
   <p style="margin:0; font-family:'Courier New',Courier,monospace; font-size:20px; font-weight:bold; color:${BRAND.ink};">${escapeHtml(p.orderNumber)}</p>
   <p style="margin:6px 0 0; font-family:Arial,Helvetica,sans-serif; font-size:13px; color:${BRAND.muted};">Cancelled on ${escapeHtml(formatDateTime(p.orderDate))}</p>`
)}
${reasonBlock}
${paymentBlock}
${label('Cancelled items')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">
  ${itemRows || `<tr><td style="padding:12px 0; font-family:Arial,Helvetica,sans-serif; font-size:14px; color:${BRAND.muted};">No items.</td></tr>`}
</table>
${paragraph(
  'The stock reserved for this order has been released back to the shop. If you did not expect this cancellation, reply to this email and we will look into it.'
)}`;

  const text = [
    `We are sorry, ${p.customerName}.`,
    '',
    `Order ${p.orderNumber} has been cancelled and will not be dispatched.`,
    `Cancelled on ${formatDateTime(p.orderDate)}.`,
    ...(p.reason ? ['', 'REASON', p.reason] : []),
    '',
    'YOUR PAYMENT',
    `Received: ${formatBDT(paid)}`,
    paymentText,
    '',
    'CANCELLED ITEMS',
    ...p.items.flatMap((item) => [
      `- ${item.name} (${item.size}) x${item.quantity} — ${formatBDT(item.totalPrice)}`,
      ...(item.atomizer
        ? [
            `  Bottle: ${item.atomizer.name}${item.atomizer.size ? ` · ${item.atomizer.size}` : ''} (+${formatBDT(item.atomizer.additionalPrice)})`,
          ]
        : []),
    ]),
    '',
    'If you did not expect this cancellation, reply to this email and we will look into it.',
  ].join('\n');

  return {
    subject: `${STORE_NAME} — your order ${p.orderNumber} has been cancelled`,
    html: layout({
      title: `Order ${p.orderNumber} cancelled`,
      preheader: `Order ${p.orderNumber} has been cancelled.`,
      body,
      storeAddress: p.storeAddress,
    }),
    text,
  };
}

/* ------------------------------------------------------------------
 *  Password reset email
 * ------------------------------------------------------------------ */

export interface PasswordResetEmailPayload {
  /** The customer's display name. */
  name: string;
  /** The PLAIN reset code. Used only to build the email body. */
  code: string;
  /** The full link the customer clicks. */
  resetUrl: string;
  /** Minutes the code stays valid. */
  expiresInMinutes: number;
  /**
   * The store's address, shown in the email header.
   *
   * Optional: blank falls back to `FALLBACK_STORE_ADDRESS`.
   */
  storeAddress?: string | null;
}

/**
 * The password-reset email.
 *
 * The code is emailed as a CODE rather than only as a link, because the
 * storefront's reset screen takes a code + new password — that keeps the
 * reset flow inside the same single-page app and avoids a second hosted
 * page that would have to carry its own styling and security review.
 *
 * The link is included as well so the customer can click straight
 * through; the code is in the URL so the screen can pre-fill it.
 */
export function buildPasswordResetEmail(payload: PasswordResetEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const { name, code, resetUrl, expiresInMinutes, storeAddress } = payload;

  const body = `${heading('Reset your password')}
${paragraph(`Hi ${name}, we received a request to reset the password on your ${STORE_NAME} account. Enter this code to choose a new one.`)}
${codeBoxes(code)}
${button(resetUrl, 'Reset your password')}
${panel(
  `${label('This code expires in')}
   <p style="margin:0; font-family:Arial,Helvetica,sans-serif; font-size:15px; line-height:24px; color:${BRAND.ink};">${escapeHtml(
     String(expiresInMinutes)
   )} minutes. You can request a new code if it expires.</p>`
)}
${paragraph(
  'If you did not request a password reset, you can safely ignore this email — your password will not change.'
)}`;

  return {
    subject: `${STORE_NAME} — reset your password`,
    html: layout({
      title: 'Reset your password',
      preheader: `Your ${STORE_NAME} password reset code is ${code}. It expires in ${expiresInMinutes} minutes.`,
      body,
      storeAddress,
    }),
    text: [
      `Hi ${name},`,
      '',
      `We received a request to reset your ${STORE_NAME} password.`,
      '',
      `Your reset code is: ${code}`,
      '',
      `Or reset it directly: ${resetUrl}`,
      '',
      `This code expires in ${expiresInMinutes} minutes.`,
      '',
      'If you did not request a password reset, you can safely ignore this email — your password will not change.',
    ].join('\n'),
  };
}
