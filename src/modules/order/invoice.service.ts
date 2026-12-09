import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import { getStoreContactEmail } from '../email/storeContact';
import type { OrderDoc } from './order.interface';
import type { PublicOrderPayment } from './orderPayment.interface';

const BDT = new Intl.NumberFormat('en-BD', {
  style: 'currency',
  currency: 'BDT',
  maximumFractionDigits: 0,
});

/** A populated customer sub-document (name/phone/email after .populate). */
interface PopulatedCustomer {
  name?: string;
  phone?: string | null;
  email?: string | null;
}

type InvoiceOrder = Omit<OrderDoc, 'customer' | 'paymentMethod'> & {
  customer?: PopulatedCustomer;
  paymentMethod?: { name?: string } | null;
};

function fmtDate(d: Date | string | undefined): string {
  if (!d) return '—';
  const date = typeof d === 'string' ? new Date(d) : d;
  if (isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function fmtDateTime(d: Date | string | undefined): string {
  if (!d) return '—';
  const date = typeof d === 'string' ? new Date(d) : d;
  if (isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export interface StreamInvoiceOptions {
  /** When true, appends a payments log at the bottom. Admin only. */
  includePaymentsLog: boolean;
  /** OrderPayment rows to render in the log. */
  payments?: PublicOrderPayment[];
}

export function streamInvoice(
  res: Response,
  order: InvoiceOrder,
  options: StreamInvoiceOptions
): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const doc = createInvoiceDocument(order);

      const filename = invoiceFilename(order);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${filename}"`
      );

      doc.on('error', (err: Error) => reject(err));
      doc.on('end', () => resolve());
      doc.pipe(res);

      drawInvoice(doc, order, options);

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * The filename an invoice is offered under, everywhere it appears —
 * the download route's `Content-Disposition` and the email attachment.
 */
export function invoiceFilename(order: {
  invoiceNumber?: string | null;
  orderNumber?: string | null;
}): string {
  return `Invoice-${order.invoiceNumber ?? order.orderNumber}.pdf`;
}

function createInvoiceDocument(order: InvoiceOrder): PDFKit.PDFDocument {
  return new PDFDocument({
    size: 'A4',
    margin: 50,
    info: {
      Title: `Invoice ${order.invoiceNumber ?? order.orderNumber}`,
      Author: 'First Sniffer',
      Subject: `Order ${order.orderNumber}`,
    },
  });
}

/**
 * Render the invoice into a PDF Buffer instead of streaming it.
 *
 * The customer's order confirmation email carries the invoice as an
 * attachment, and an email attachment has to be a value in memory — there is
 * no response stream to pipe into. So the PDF is collected into a Buffer
 * here, and the transport sends that.
 *
 * `drawInvoice` is already independent of the transport, so this is the same
 * document the download route produces — byte for byte — just collected
 * instead of streamed.
 */
export function buildInvoiceBuffer(
  order: InvoiceOrder,
  options: StreamInvoiceOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = createInvoiceDocument(order);
      const chunks: Buffer[] = [];

      doc.on('error', (err: Error) => reject(err));
      doc.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      doc.on('end', () => resolve(Buffer.concat(chunks)));

      drawInvoice(doc, order, options);

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function drawInvoice(
  doc: PDFKit.PDFDocument,
  order: InvoiceOrder,
  { includePaymentsLog, payments }: StreamInvoiceOptions
): void {
  const pageWidth = doc.page.width;
  const margin = 50;
  const contentWidth = pageWidth - margin * 2;

  /* ----- Header ----- */
  doc
    .font('Helvetica-Bold')
    .fontSize(20)
    .fillColor('#111111')
    .text('First Sniffer', margin, margin);

  doc
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#666666')
    .text(getStoreContactEmail(), margin, margin + 26);

  // Right-side invoice label
  doc
    .font('Helvetica-Bold')
    .fontSize(24)
    .fillColor('#111111')
    .text('INVOICE', margin, margin, {
      width: contentWidth,
      align: 'right',
    });

  doc
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#666666')
    .text(`Invoice #: ${order.invoiceNumber ?? '—'}`, margin, margin + 30, {
      width: contentWidth,
      align: 'right',
    })
    .text(`Order #: ${order.orderNumber}`, margin, margin + 42, {
      width: contentWidth,
      align: 'right',
    })
    .text(`Issued: ${fmtDate(order.createdAt)}`, margin, margin + 54, {
      width: contentWidth,
      align: 'right',
    });

  /* ----- Divider ----- */
  const dividerY = margin + 90;
  doc
    .moveTo(margin, dividerY)
    .lineTo(pageWidth - margin, dividerY)
    .lineWidth(0.5)
    .strokeColor('#E5E5E5')
    .stroke();

  /* ----- Bill to ----- */
  const billY = dividerY + 16;
  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor('#888888')
    .text('BILL TO', margin, billY, { characterSpacing: 1.5 });

  /**
   * THE BILL-TO BLOCK.
   *
   * A guest's details live in `guestInfo` (an immutable snapshot taken at
   * checkout); a registered customer's live details live on the populated
   * `customer`. The invoice has to read whichever is present — a guest
   * order would otherwise print "Customer" with no name and no phone.
   *
   * The guest snapshot wins where both exist, because it is what the order
   * was actually placed with.
   */
  const billTo = {
    name: order.guestInfo?.name ?? order.customer?.name,
    phone: order.guestInfo?.phone ?? order.customer?.phone,
    email: order.guestInfo?.email ?? order.customer?.email,
  };

  doc
    .font('Helvetica-Bold')
    .fontSize(11)
    .fillColor('#111111')
    .text(billTo.name ?? 'Customer', margin, billY + 14);

  doc.font('Helvetica').fontSize(9).fillColor('#444444');

  const addr = order.shippingAddress;
  const phone = billTo.phone;
  let nextY = billY + 30;
  if (addr?.address) {
    doc.text(addr.address, margin, nextY, { width: contentWidth / 2 });
    nextY = doc.y + 2;
  }
  if (addr?.area || addr?.district) {
    const tail = [addr?.area, addr?.district].filter(Boolean).join(', ');
    doc.text(tail, margin, nextY, { width: contentWidth / 2 });
    nextY = doc.y + 2;
  }
  if (phone) {
    doc.text(String(phone), margin, nextY);
    nextY = doc.y + 2;
  }
  if (billTo.email) {
    doc.text(String(billTo.email), margin, nextY);
    nextY = doc.y + 2;
  }
  /**
   * THE COURIER carrying this parcel.
   *
   * Read from the SNAPSHOT, so the invoice names the partner the order
   * actually went out with — even if the static partner list in the code
   * has changed since. Omitted on orders placed before delivery
   * partners existed.
   */
  if (order.deliveryPartnerSnapshot?.name) {
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#444444')
      .text(`Delivery partner: ${order.deliveryPartnerSnapshot.name}`, margin, nextY);
    nextY = doc.y + 2;
  }

  /* ----- Items table ----- */
  const tableTop = Math.max(nextY + 20, billY + 100);
  drawTableHeader(doc, margin, tableTop, contentWidth, [
    'Item',
    'Size',
    'Qty',
    'Unit',
    'Total',
  ]);
  let rowY = tableTop + 22;

  if (order.items.length === 0 && order.combos.length === 0) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(9)
      .fillColor('#888888')
      .text('No items', margin + 8, rowY + 4);
    rowY += 22;
  }

  for (const item of order.items) {
    if (rowY > doc.page.height - 200) {
      doc.addPage();
      rowY = margin;
    }
    const name = item.productSnapshot?.name ?? 'Item';
    drawTableRow(doc, margin, rowY, contentWidth, [
      name,
      String(item.size),
      /**
       * The Qty column is the NUMBER OF BOTTLES, not the volume.
       *
       * `item.quantity` is how many decant units the customer bought
       * and `item.millilitres` is the TOTAL volume dispensed
       * (`sizeInMl(size) × quantity`) — a different thing entirely.
       * Printing the millilitres here made a 3ml bottle bought once
       * read as "Size 3ml · Qty 3ml", i.e. three bottles, which is
       * both wrong and identical to the Size column.
       */
      String(item.quantity),
      BDT.format(item.unitPrice),
      BDT.format(item.totalPrice),
    ]);
    rowY += 22;

    /**
     * THE BOTTLE (ATOMIZER) THIS LINE SHIPS IN.
     *
     * Printed as an indented sub-line under the product name, so it is
     * unambiguously associated with that product: the name and size of
     * the bottle, and the per-bottle add-on that was charged.
     *
     * The values come from the ORDER SNAPSHOT, not from the live
     * atomizer document — so an admin renaming or re-pricing a bottle
     * later cannot rewrite an invoice that was already issued.
     *
     * Orders placed before bottles were required have no snapshot, so
     * the sub-line is simply omitted for them.
     */
    const atomizer = item.atomizer;
    if (atomizer) {
      const atomizerSize = atomizer.size ? ` · ${atomizer.size}` : '';
      /**
       * THE CUSTOMER'S OWN NAME FOR THEIR BOTTLE.
       *
       * Printed in quotes after the bottle's own name, so the person
       * packing the parcel can read the label the customer asked for
       * ("Bottle: Travel Spray · 10ml ("Rahim's Hawas")"). Without it
       * the customer would get a bottle with a name on it that nothing
       * on the paperwork mentions.
       */
      const nickname = atomizer.nickname?.trim();
      const nicknamePart = nickname ? ` ("${nickname}")` : '';
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor('#666666')
        .text(
          `Bottle: ${atomizer.name}${atomizerSize}${nicknamePart} (+${BDT.format(
            atomizer.additionalPrice
          )})`,
          margin + 8,
          rowY,
          { width: contentWidth * 0.5 - 8, lineBreak: false, ellipsis: true }
        );
      rowY += 14;
    }
  }

  for (const combo of order.combos) {
    if (rowY > doc.page.height - 200) {
      doc.addPage();
      rowY = margin;
    }
    drawTableRow(doc, margin, rowY, contentWidth, [
      `Combo: ${combo.name}`,
      '—',
      `×${combo.quantity}`,
      BDT.format(combo.unitPrice),
      BDT.format(combo.totalPrice),
    ]);
    rowY += 22;
  }

  // Footer rule under the table
  rowY += 4;
  doc
    .moveTo(margin, rowY)
    .lineTo(pageWidth - margin, rowY)
    .lineWidth(0.5)
    .strokeColor('#E5E5E5')
    .stroke();
  rowY += 14;

  /* ----- Totals block (right-aligned) -----
   *
   * A TWO-COLUMN GRID with a fixed gutter.
   *
   * WHY NOT ONE WIDE LABEL COLUMN
   * ------------------------------
   * The label used to live in a 120pt-wide box, but the labels are not
   * short: "Shipping (Inside Chattogram)" is 156pt wide at 10pt
   * Helvetica, and a longer delivery-zone name runs past 190pt. So the
   * label WRAPPED onto a second line — while `rowY` advanced by only
   * one line height. The wrapped second line therefore landed ON TOP of
   * the next row, and the divider rule struck through it. On the
   * invoice that read as "Shipping (Inside / Chattogram)" overlapping
   * "Total".
   *
   * THE FIX
   * -------
   * 1. The label column is wide enough for the longest realistic
   *    label, and the label is measured BEFORE drawing. If it still
   *    would not fit, it is TRUNCATED with an ellipsis rather than
   *    wrapped — a wrapped label is what caused the collision.
   * 2. `rowY` advances by a FIXED line height, so every row in the
   *    grid is exactly one line tall and two rows can never overlap.
   */
  /**
   * The width of the whole totals grid.
   *
   * 300pt is enough for "Shipping (Inside Dhaka Metropolitan)" (197pt)
   * plus the value column, so the common case needs no truncation at
   * all. The block still sits on the right of the page.
   */
  const totalsWidth = 300;
  const totalsLeft = pageWidth - margin - totalsWidth;
  const totalsValueX = pageWidth - margin;
  const lineH = 16;
  /** The value column, right-aligned against the page margin. */
  const valueWidth = 92;
  /** The label column: everything left of the gutter. */
  const labelWidth = totalsWidth - valueWidth;

  const drawTotalLine = (
    label: string,
    value: string,
    opts: { bold?: boolean; color?: string } = {}
  ): void => {
    const font = opts.bold ? 'Helvetica-Bold' : 'Helvetica';
    const size = opts.bold ? 11 : 10;

    /**
     * TRUNCATE rather than wrap.
     *
     * The label is measured and shortened to fit the column. Wrapping is
     * what produced the overlap in the first place — and a totals block
     * is a grid, so every row must stay exactly one line tall.
     *
     * `widthOfString` measures with the CURRENT font, so the font and
     * size are set before measuring rather than passed as options.
     */
    doc.font(font).fontSize(size);
    const natural = doc.widthOfString(label);
    let text = label;
    if (natural > labelWidth) {
      let ellipsis = `${label}…`;
      // Drop characters from the end until the ellipsis fits.
      while (
        ellipsis.length > 1 &&
        doc.widthOfString(ellipsis) > labelWidth
      ) {
        ellipsis = `${ellipsis.slice(0, -2).trimEnd()}…`;
      }
      text = ellipsis;
    }

    doc
      .font(font)
      .fontSize(size)
      .fillColor(opts.color ?? '#444444')
      .text(text, totalsLeft, rowY, {
        width: labelWidth,
        align: 'right',
        lineBreak: false,
        ellipsis: true,
      });

    doc
      .font(font)
      .fontSize(size)
      .fillColor(opts.color ?? '#111111')
      .text(value, totalsValueX - valueWidth, rowY, {
        width: valueWidth,
        align: 'right',
        lineBreak: false,
      });

    rowY += opts.bold ? lineH + 2 : lineH;
  };

  drawTotalLine('Subtotal', BDT.format(order.subtotal));
  if (order.discount > 0) {
    drawTotalLine(
      order.couponCode ? `Discount (${order.couponCode})` : 'Discount',
      `- ${BDT.format(order.discount)}`
    );
  }
  if (order.shippingCharge > 0) {
    /**
     * The delivery option NAME comes from the snapshot, so the invoice
     * names the option the customer actually chose — even if the admin
     * has since renamed it or re-priced it.
     */
    const shippingLabel = order.shippingSnapshot?.name
      ? `Shipping (${order.shippingSnapshot.name})`
      : 'Shipping';
    drawTotalLine(shippingLabel, BDT.format(order.shippingCharge));
  }

  // Divider before total
  doc
    .moveTo(totalsLeft, rowY - 2)
    .lineTo(totalsValueX, rowY - 2)
    .lineWidth(0.5)
    .strokeColor('#E5E5E5')
    .stroke();
  rowY += 4;

  drawTotalLine('Total', BDT.format(order.total), { bold: true });

  /**
   * THE ADVANCE / BALANCE SPLIT.
   *
   * `paidAmount` is money the store has actually RECEIVED. The advance
   * is money the customer OWES up front. Those are different things,
   * and the old invoice collapsed them: it printed "Due: 260" on an
   * order where 78 was still owed up front, so a customer reading the
   * invoice was told they owed the whole amount — contradicting the
   * 30% they were quoted at checkout.
   *
   * The invoice now shows the three distinct numbers:
   *
   *   Advance due    — the up-front amount from the frozen snapshot
   *   Received       — what has actually been paid in
   *   Balance due    — what is still owed (on delivery)
   *
   * The arithmetic is anchored on the FROZEN snapshot, so the invoice
   * always describes the terms the customer agreed to, not whatever the
   * live advance rule says today.
   */
  const snapshot = order.paymentSnapshot;
  const advanceRequired = snapshot?.advanceRequired === true;
  const advanceAmount = advanceRequired
    ? Math.max(0, Math.min(snapshot?.advanceAmount ?? 0, order.total))
    : 0;
  const paid = order.paidAmount ?? 0;

  if (advanceRequired) {
    const advanceLabel = snapshot?.payFullAmount
      ? 'Full payment'
      : `Advance due (${snapshot?.advancePercent ?? 0}%)`;
    drawTotalLine(advanceLabel, BDT.format(advanceAmount), {
      color: '#444444',
    });
  }

  drawTotalLine('Received', BDT.format(paid), {
    color: paid > 0 ? '#0F766E' : '#444444',
  });

  /**
   * THE BALANCE.
   *
   * What is still owed = the total, minus everything already received.
   * When an advance was quoted, the advance itself counts toward the
   * balance only once it has actually been received — otherwise the
   * invoice would show the balance as already partly settled before
   * the money arrived.
   */
  const balanceDue = Math.max(0, order.total - paid);

  if (paid > order.total) {
    drawTotalLine('Overpaid', BDT.format(paid - order.total), {
      color: '#0F766E',
    });
    drawTotalLine('Balance due', BDT.format(0), {
      color: '#0F766E',
      bold: true,
    });
  } else {
    drawTotalLine('Balance due', BDT.format(balanceDue), {
      bold: true,
      color: balanceDue === 0 ? '#0F766E' : '#B91C1C',
    });
  }

  /* ----- Payment status pill ----- */
  rowY += 8;
  const status = order.paymentStatus ?? 'unpaid';
  const statusLabels: Record<string, string> = {
    unpaid: 'Unpaid',
    pending_verification: 'Awaiting verification',
    paid: 'Paid',
    refunded: 'Refunded',
    failed: 'Failed',
  };
  const statusColors: Record<string, string> = {
    unpaid: '#B91C1C',
    pending_verification: '#B45309',
    paid: '#0F766E',
    refunded: '#525252',
    failed: '#B91C1C',
  };
  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor(statusColors[status] ?? '#525252')
    .text(
      `PAYMENT STATUS: ${(statusLabels[status] ?? status).toUpperCase()}`,
      totalsLeft,
      rowY,
      { width: 200, align: 'right', characterSpacing: 1 }
    );

  /* ----- Payments log (admin only) ----- */
  if (includePaymentsLog && payments && payments.length > 0) {
    rowY += 36;
    if (rowY > doc.page.height - 120) {
      doc.addPage();
      rowY = margin;
    }
    doc
      .font('Helvetica-Bold')
      .fontSize(8)
      .fillColor('#888888')
      .text('PAYMENTS LOG', margin, rowY, { characterSpacing: 1.5 });
    rowY += 16;
    drawTableHeader(doc, margin, rowY, contentWidth, [
      'Date',
      'Amount',
      'Note',
      'Recorded by',
    ]);
    rowY += 22;
    for (const p of payments) {
      if (rowY > doc.page.height - 80) {
        doc.addPage();
        rowY = margin;
      }
      drawTableRow(
        doc,
        margin,
        rowY,
        contentWidth,
        [
          fmtDate(p.createdAt),
          BDT.format(p.amount),
          p.note ?? '—',
          p.createdBy?.name ?? '—',
        ],
        { ellipsisAt: 2 }
      );
      rowY += 22;
    }
  }

  /* ----- Footer ----- */
  /**
   * The footer is anchored to the BOTTOM MARGIN, not to the raw page
   * height.
   *
   * Previously it was placed at `doc.page.height - 60`, which put the
   * second line BELOW the bottom margin (`page.height - margin` =
   * 791.89). PDFKit treats text drawn past the bottom margin as an
   * overflow and silently starts a new page — so every invoice grew a
   * blank second page.
   *
   * `lineBreak: false` keeps each line as a single unbroken line, and
   * the explicit `y` keeps the two lines from colliding. Together they
   * guarantee the footer stays on the last page.
   */
  const bottomMarginY = doc.page.height - margin;
  const footerY = bottomMarginY - 26;
  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor('#888888')
    .text('Thank you for your purchase.', margin, footerY, {
      width: contentWidth,
      align: 'center',
      lineBreak: false,
    })
    .text(`Generated ${fmtDateTime(new Date())}`, margin, footerY + 12, {
      width: contentWidth,
      align: 'center',
      lineBreak: false,
    });
}

function drawTableHeader(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  cols: string[]
): void {
  const widths = computeColumnWidths(width, cols.length);
  let cx = x;
  doc.font('Helvetica-Bold').fontSize(8).fillColor('#888888');
  cols.forEach((label, i) => {
    doc.text(label.toUpperCase(), cx + 4, y, {
      width: widths[i] - 8,
      align: i === 0 ? 'left' : 'right',
      characterSpacing: 1.5,
      ellipsis: true,
    });
    cx += widths[i];
  });
  doc
    .moveTo(x, y + 14)
    .lineTo(x + width, y + 14)
    .lineWidth(0.5)
    .strokeColor('#E5E5E5')
    .stroke();
}

function drawTableRow(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  cols: string[],
  opts: { ellipsisAt?: number } = {}
): void {
  const widths = computeColumnWidths(width, cols.length);
  let cx = x;
  doc.font('Helvetica').fontSize(9).fillColor('#111111');
  cols.forEach((label, i) => {
    doc.text(label, cx + 4, y + 4, {
      width: widths[i] - 8,
      align: i === 0 ? 'left' : 'right',
      ellipsis: i === (opts.ellipsisAt ?? 0),
    });
    cx += widths[i];
  });
}

function computeColumnWidths(totalWidth: number, n: number): number[] {
  if (n === 4) {
    return [0.2, 0.2, 0.4, 0.2].map((r) => r * totalWidth);
  }
  // 5-column default for items: Item, Size, Qty, Unit, Total
  return [0.5, 0.12, 0.12, 0.13, 0.13].map((r) => r * totalWidth);
}
