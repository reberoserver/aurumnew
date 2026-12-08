/**
 * AURUM — Pure TypeScript PDF 1.4 Statement Generator
 *
 * Produces standards-compliant, multi-page PDF 1.4 binary documents using built-in
 * PDF Type1 fonts (Helvetica, Helvetica-Bold, Courier) with /WinAnsiEncoding
 * for full French accented character support and zero external native dependencies.
 */

export interface PdfStatementLine {
  date: string;
  reference: string;
  category: string;
  description: string;
  direction: string;
  amountRwf: number;
  balanceAfterRwf: number;
  status: string;
}

export interface PdfStatementInput {
  statementReference: string;
  generatedAtIso: string;
  memberName: string;
  memberId: string;
  memberEmail: string;
  walletId: string;
  walletStatus: string;
  currency?: string;
  language?: 'fr' | 'en' | 'ln';
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  openingBalanceRwf: number;
  totalCreditsRwf: number;
  totalDebitsRwf: number;
  closingBalanceRwf: number;
  promotionalBalanceRwf: number;
  reservedBalanceRwf: number;
  transactions: PdfStatementLine[];
}

const WINANSI_SPECIAL_MAP: Record<number, number> = {
  0x20ac: 0x80, // €
  0x201a: 0x82, // ‚
  0x0192: 0x83, // ƒ
  0x201e: 0x84, // „
  0x2026: 0x85, // …
  0x2020: 0x86, // †
  0x2021: 0x87, // ‡
  0x02c6: 0x88, // ˆ
  0x2030: 0x89, // ‰
  0x0160: 0x8a, // Š
  0x2039: 0x8b, // ‹
  0x0152: 0x8c, // Œ
  0x017d: 0x8e, // Ž
  0x2018: 0x91, // ‘
  0x2019: 0x92, // ’
  0x201c: 0x93, // “
  0x201d: 0x94, // ”
  0x2022: 0x95, // •
  0x2013: 0x96, // –
  0x2014: 0x97, // —
  0x02dc: 0x98, // ˜
  0x2122: 0x99, // ™
  0x0161: 0x9a, // š
  0x203a: 0x9b, // ›
  0x0153: 0x9c, // œ
  0x017e: 0x9e, // ž
  0x0178: 0x9f, // Ÿ
};

function sanitizePdfWinAnsi(text: string): string {
  const cleaned = String(text || '').replace(/[\r\n\t]+/g, ' ');
  let out = '';
  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      const ch = cleaned[i];
      if (ch === '\\') out += '\\\\';
      else if (ch === '(') out += '\\(';
      else if (ch === ')') out += '\\)';
      else out += ch;
    } else if (code >= 0xa0 && code <= 0xff) {
      out += String.fromCharCode(code);
    } else if (WINANSI_SPECIAL_MAP[code] !== undefined) {
      out += String.fromCharCode(WINANSI_SPECIAL_MAP[code]);
    } else {
      out += ' ';
    }
  }
  return out;
}

function truncateText(text: string, maxLen: number): string {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 3))}...`;
}

function formatMoneyUnit(n: number, currency = 'USD', language: 'fr' | 'en' | 'ln' = 'fr'): string {
  const cur = String(currency || 'USD').toUpperCase();
  const raw = Math.trunc(Number(n) || 0);
  const sep = language === 'en' ? ',' : ' ';
  if (cur === 'USD') {
    const absCents = Math.abs(raw);
    const wholeDollars = Math.floor(absCents / 100);
    const cents = String(absCents % 100).padStart(2, '0');
    const wholeStr = wholeDollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, sep);
    const dec = language === 'en' ? '.' : ',';
    return `${raw < 0 ? '-' : ''}$${wholeStr}${dec}${cents} USD`;
  }
  const absStr = Math.abs(raw).toString().replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  const label = cur === 'CDF' ? 'FC' : cur;
  return raw < 0 ? `-${absStr} ${label}` : `${absStr} ${label}`;
}

function translateDirectionLabel(dir: string, lang: 'fr' | 'en' | 'ln'): string {
  const up = String(dir || '').toUpperCase();
  if (lang === 'en') return up;
  if (lang === 'ln') {
    if (up === 'CREDIT') return 'KREDI';
    if (up === 'DEBIT') return 'DEBI';
    if (up === 'NEUTRAL') return 'KATIKATI';
    return up;
  }
  if (up === 'CREDIT') return 'CRÉDIT';
  if (up === 'DEBIT') return 'DÉBIT';
  if (up === 'NEUTRAL') return 'NEUTRE';
  return up;
}

function translateWalletStatus(status: string, lang: 'fr' | 'en' | 'ln'): string {
  const up = String(status || 'ACTIVE').toUpperCase();
  if (lang === 'en') return up;
  if (lang === 'ln') {
    if (up === 'ACTIVE') return 'EZALI KOSALA';
    if (up === 'FROZEN') return 'EKANGAMI';
    return up;
  }
  if (up === 'ACTIVE') return 'ACTIF';
  if (up === 'FROZEN') return 'GELÉ';
  return up;
}

export function buildWalletStatementPdf(input: PdfStatementInput): Buffer {
  const lang: 'fr' | 'en' | 'ln' = input.language === 'en' || input.language === 'ln' ? input.language : 'fr';
  const isEn = lang === 'en';
  const isLn = lang === 'ln';
  const statementCurrency = String(input.currency || 'USD').toUpperCase();
  const formatMoney = (n: number) => formatMoneyUnit(n, statementCurrency, lang);

  const labels = isEn
    ? {
        officialHeader: 'OFFICIAL MEMBER WALLET STATEMENT',
        locationLine: `Kinshasa, DRC  |  https://aurum.cd  |  Currency: ${statementCurrency}`,
        refPrefix: 'Ref:',
        pageOf: (p: number, tot: number) => `Page ${p} of ${tot}`,
        member: 'Member:',
        memberId: 'Member ID:',
        email: 'Email:',
        walletId: 'Wallet ID:',
        status: 'Status:',
        period: 'Period:',
        from: 'From:',
        to: 'To:  ',
        issued: 'Issued:',
        reconHeading: `WITHDRAWABLE BALANCE RECONCILIATION (${statementCurrency})`,
        opening: 'Opening:',
        credits: '+ Credits:',
        debits: '- Debits:',
        closing: '= Closing:',
        promoLine: `Non-Withdrawable Promotional Balance: ${formatMoney(input.promotionalBalanceRwf)}   |   Reserved Withdrawal/Payout Queue: ${formatMoney(input.reservedBalanceRwf)}`,
        colDate: 'DATE (UTC)',
        colRef: 'TX REFERENCE',
        colCat: 'CATEGORY / DESCRIPTION',
        colDir: 'DIR',
        colAmount: 'AMOUNT',
        colBal: 'BAL AFTER',
        emptyRow: 'No ledger transactions recorded within the selected statement period.',
        footerCheck: `Generated from authoritative AURUM immutable ledger records. Formula check: ${formatMoney(input.openingBalanceRwf)} + ${formatMoney(input.totalCreditsRwf)} - ${formatMoney(input.totalDebitsRwf)} = ${formatMoney(input.closingBalanceRwf)}.`,
      }
    : isLn
      ? {
          officialHeader: 'MOKANDA YA OFISIELE YA PORTEFEUILLE YA MOSANGANI',
          locationLine: `Kinshasa, RDC  |  https://aurum.cd  |  Mbongo: ${statementCurrency}`,
          refPrefix: 'Ref:',
          pageOf: (p: number, tot: number) => `Lokasa ${p} na ${tot}`,
          member: 'Mosangani:',
          memberId: 'ID Mosangani:',
          email: 'Imele:',
          walletId: 'Portefeuille:',
          status: 'Etat:',
          period: 'Eleko:',
          from: 'Banda:',
          to: 'Kino:',
          issued: 'Ebimi:',
          reconHeading: `BOYOKANI YA SOLDE EKOKI KOBIMISAMA (${statementCurrency})`,
          opening: 'Ebandeli:',
          credits: '+ Bakredit:',
          debits: '- Badebit:',
          closing: '= Suka:',
          promoLine: `Solde ya promo ekoki kobimisa te: ${formatMoney(input.promotionalBalanceRwf)}   |   Ebombami mpo na kobimisa: ${formatMoney(input.reservedBalanceRwf)}`,
          colDate: 'MOKOLO (UTC)',
          colRef: 'REFERANSI TX',
          colCat: 'KATEGORI / NDIMBOLA',
          colDir: 'NZELA',
          colAmount: 'MOTANGO',
          colBal: 'SOLDE NSIMA',
          emptyRow: 'Mosala moko te ekomami na eleko oyo oponi.',
          footerCheck: `Esalami uta na buku ya misolo ya AURUM. Botali: ${formatMoney(input.openingBalanceRwf)} + ${formatMoney(input.totalCreditsRwf)} - ${formatMoney(input.totalDebitsRwf)} = ${formatMoney(input.closingBalanceRwf)}.`,
        }
      : {
          officialHeader: 'RELEVÉ OFFICIEL DE PORTEFEUILLE MEMBRE',
          locationLine: `Kinshasa, RDC  |  https://aurum.cd  |  Devise : ${statementCurrency}`,
          refPrefix: 'Réf :',
          pageOf: (p: number, tot: number) => `Page ${p} sur ${tot}`,
          member: 'Membre :',
          memberId: 'ID Membre :',
          email: 'E-mail :',
          walletId: 'Portefeuille :',
          status: 'Statut :',
          period: 'Période :',
          from: 'Du :',
          to: 'Au :',
          issued: 'Émis le :',
          reconHeading: `RAPPROCHEMENT DU SOLDE RETIRABLE (${statementCurrency})`,
          opening: 'Ouverture :',
          credits: '+ Crédits :',
          debits: '- Débits :',
          closing: '= Clôture :',
          promoLine: `Solde promotionnel non retirable : ${formatMoney(input.promotionalBalanceRwf)}   |   Réservé file de retrait/paiement : ${formatMoney(input.reservedBalanceRwf)}`,
          colDate: 'DATE (UTC)',
          colRef: 'RÉFÉRENCE TX',
          colCat: 'CATÉGORIE / DESCRIPTION',
          colDir: 'SENS',
          colAmount: 'MONTANT',
          colBal: 'SOLDE APRÈS',
          emptyRow: 'Aucune opération enregistrée dans le grand livre sur la période sélectionnée.',
          footerCheck: `Document généré depuis le grand livre immuable AURUM. Contrôle : ${formatMoney(input.openingBalanceRwf)} + ${formatMoney(input.totalCreditsRwf)} - ${formatMoney(input.totalDebitsRwf)} = ${formatMoney(input.closingBalanceRwf)}.`,
        };

  // Page dimensions: A4 Portrait 595 x 842 pt
  const PAGE_W = 595;
  const PAGE_H = 842;
  const MARGIN_L = 40;
  const MARGIN_R = 555;

  const pageStreams: string[] = [];

  const drawText = (x: number, y: number, font: 'F1' | 'F2' | 'F3', size: number, text: string, rgb = '0.1 0.14 0.2'): string =>
    `BT /${font} ${size} Tf ${rgb} rg 1 0 0 1 ${x.toFixed(1)} ${y.toFixed(1)} Tm (${sanitizePdfWinAnsi(text)}) Tj ET\n`;

  const drawLine = (x1: number, y1: number, x2: number, y2: number, width = 0.6, rgb = '0.82 0.85 0.89'): string =>
    `${width.toFixed(2)} w ${rgb} RG ${x1.toFixed(1)} ${y1.toFixed(1)} m ${x2.toFixed(1)} ${y2.toFixed(1)} l S\n`;

  const drawRect = (x: number, y: number, w: number, h: number, fillRgb: string): string =>
    `${fillRgb} rg ${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re f\n`;

  const rowsPerFirstPage = 26;
  const rowsPerNextPage = 38;

  const chunks: PdfStatementLine[][] = [];
  if (input.transactions.length === 0) {
    chunks.push([]);
  } else {
    chunks.push(input.transactions.slice(0, rowsPerFirstPage));
    for (let i = rowsPerFirstPage; i < input.transactions.length; i += rowsPerNextPage) {
      chunks.push(input.transactions.slice(i, i + rowsPerNextPage));
    }
  }

  const totalPages = chunks.length;

  chunks.forEach((pageRows, pageIdx) => {
    let s = '';
    const isFirst = pageIdx === 0;

    // Header dark slate banner
    s += drawRect(0, PAGE_H - 78, PAGE_W, 78, '0.06 0.09 0.15');
    s += drawText(MARGIN_L, PAGE_H - 34, 'F2', 18, 'AURUM', '0.91 0.79 0.52');
    s += drawText(MARGIN_L + 78, PAGE_H - 34, 'F1', 10, labels.officialHeader, '0.92 0.94 0.97');
    s += drawText(MARGIN_L, PAGE_H - 54, 'F1', 8.5, labels.locationLine, '0.72 0.76 0.83');
    s += drawText(420, PAGE_H - 34, 'F3', 8.5, `${labels.refPrefix} ${truncateText(input.statementReference, 22)}`, '0.91 0.79 0.52');
    s += drawText(420, PAGE_H - 50, 'F3', 8, labels.pageOf(pageIdx + 1, totalPages), '0.78 0.82 0.88');

    let y = PAGE_H - 102;

    if (isFirst) {
      // Member & Period Block
      s += drawRect(MARGIN_L, y - 62, MARGIN_R - MARGIN_L, 70, '0.96 0.97 0.98');
      s += drawText(MARGIN_L + 10, y - 6, 'F2', 9, `${labels.member} ${truncateText(input.memberName, 40)}`);
      s += drawText(MARGIN_L + 10, y - 20, 'F1', 8.5, `${labels.memberId} ${input.memberId}`);
      s += drawText(MARGIN_L + 10, y - 34, 'F1', 8.5, `${labels.email} ${truncateText(input.memberEmail, 42)}`);
      s += drawText(
        MARGIN_L + 10,
        y - 48,
        'F1',
        8.5,
        `${labels.walletId} ${input.walletId}   (${labels.status} ${translateWalletStatus(input.walletStatus, lang)})`
      );

      s += drawText(335, y - 6, 'F2', 9, `${labels.period} ${truncateText(input.periodLabel, 30)}`);
      s += drawText(335, y - 20, 'F1', 8.5, `${labels.from} ${input.periodStart.slice(0, 19).replace('T', ' ')} UTC`);
      s += drawText(335, y - 34, 'F1', 8.5, `${labels.to} ${input.periodEnd.slice(0, 19).replace('T', ' ')} UTC`);
      s += drawText(335, y - 48, 'F1', 8.5, `${labels.issued} ${input.generatedAtIso.slice(0, 19).replace('T', ' ')} UTC`);

      y -= 82;

      // Balance Reconciliation Summary Box
      s += drawRect(MARGIN_L, y - 46, MARGIN_R - MARGIN_L, 52, '0.98 0.96 0.90');
      s += drawText(MARGIN_L + 10, y - 8, 'F2', 8.5, labels.reconHeading, '0.45 0.30 0.05');
      s += drawText(MARGIN_L + 10, y - 24, 'F3', 8.5, `${labels.opening} ${formatMoney(input.openingBalanceRwf)}`);
      s += drawText(MARGIN_L + 145, y - 24, 'F3', 8.5, `${labels.credits} ${formatMoney(input.totalCreditsRwf)}`, '0.05 0.45 0.25');
      s += drawText(MARGIN_L + 280, y - 24, 'F3', 8.5, `${labels.debits} ${formatMoney(input.totalDebitsRwf)}`, '0.65 0.15 0.15');
      s += drawText(MARGIN_L + 400, y - 24, 'F3', 8.5, `${labels.closing} ${formatMoney(input.closingBalanceRwf)}`, '0.1 0.14 0.2');
      s += drawText(MARGIN_L + 10, y - 38, 'F1', 8, labels.promoLine, '0.35 0.4 0.48');

      y -= 66;
    }

    // Table Header
    s += drawRect(MARGIN_L, y - 14, MARGIN_R - MARGIN_L, 18, '0.12 0.16 0.24');
    s += drawText(MARGIN_L + 6, y - 9, 'F2', 7.5, labels.colDate, '1 1 1');
    s += drawText(MARGIN_L + 78, y - 9, 'F2', 7.5, labels.colRef, '1 1 1');
    s += drawText(MARGIN_L + 172, y - 9, 'F2', 7.5, labels.colCat, '1 1 1');
    s += drawText(MARGIN_L + 345, y - 9, 'F2', 7.5, labels.colDir, '1 1 1');
    s += drawText(MARGIN_L + 382, y - 9, 'F2', 7.5, labels.colAmount, '1 1 1');
    s += drawText(MARGIN_L + 448, y - 9, 'F2', 7.5, labels.colBal, '1 1 1');
    y -= 24;

    if (pageRows.length === 0) {
      s += drawText(MARGIN_L + 10, y - 8, 'F1', 9, labels.emptyRow, '0.4 0.45 0.52');
    } else {
      for (let i = 0; i < pageRows.length; i++) {
        const row = pageRows[i];
        if (i % 2 === 1) {
          s += drawRect(MARGIN_L, y - 5, MARGIN_R - MARGIN_L, 15, '0.97 0.98 0.99');
        }
        const dateStr = String(row.date || '').slice(0, 16).replace('T', ' ');
        const refStr = truncateText(row.reference, 17);
        const catDesc = truncateText(`${row.category}: ${row.description}`, 34);
        const dirStr = truncateText(translateDirectionLabel(row.direction, lang), 7);
        const amtStr = truncateText(formatMoney(row.amountRwf), 14);
        const balStr = truncateText(formatMoney(row.balanceAfterRwf), 14);

        s += drawText(MARGIN_L + 6, y, 'F3', 7, dateStr);
        s += drawText(MARGIN_L + 78, y, 'F3', 7, refStr);
        s += drawText(MARGIN_L + 172, y, 'F1', 7.5, catDesc);
        s += drawText(MARGIN_L + 345, y, 'F2', 7, dirStr);
        s += drawText(MARGIN_L + 382, y, 'F3', 7, amtStr);
        s += drawText(MARGIN_L + 448, y, 'F3', 7, balStr);
        y -= 15.5;
      }
    }

    // Footer
    s += drawLine(MARGIN_L, 48, MARGIN_R, 48, 0.5, '0.82 0.85 0.89');
    s += drawText(MARGIN_L, 34, 'F1', 7.2, truncateText(labels.footerCheck, 118), '0.4 0.45 0.52');

    pageStreams.push(s);
  });

  // Assemble PDF objects with WinAnsiEncoding for French accented glyphs
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  for (let i = 0; i < pageStreams.length; i++) {
    pageObjNums.push(6 + i * 2);
  }

  objects[1] = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;
  objects[2] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>\nendobj\n`;
  objects[3] = `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`;
  objects[4] = `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n`;
  objects[5] = `5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>\nendobj\n`;

  for (let i = 0; i < pageStreams.length; i++) {
    const pageObj = 6 + i * 2;
    const streamObj = 7 + i * 2;
    const contentBuf = Buffer.from(pageStreams[i], 'latin1');
    objects[pageObj] =
      `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${streamObj} 0 R >>\nendobj\n`;
    objects[streamObj] =
      `${streamObj} 0 obj\n<< /Length ${contentBuf.length} >>\nstream\n${pageStreams[i]}endstream\nendobj\n`;
  }

  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const parts: Buffer[] = [Buffer.from(header, 'latin1')];
  const offsets: number[] = [0];
  let currentOffset = parts[0].length;

  for (let idx = 1; idx < objects.length; idx++) {
    offsets[idx] = currentOffset;
    const buf = Buffer.from(objects[idx], 'latin1');
    parts.push(buf);
    currentOffset += buf.length;
  }

  const xrefOffset = currentOffset;
  let xref = `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let idx = 1; idx < objects.length; idx++) {
    xref += `${String(offsets[idx]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));

  return Buffer.concat(parts);
}
