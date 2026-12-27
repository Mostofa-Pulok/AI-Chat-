export interface ParsedScanCode {
  itemCode: string;
  scannedDescription?: string;
  rawText: string;
  sourceKind:
    | 'qr_delimited'
    | 'barcode_tmgo'
    | 'barcode_chassis'
    | 'vehicle_reg'
    | 'barcode_last12'
    | 'plain';
}

function stripBarcodeControlChars(text: string): string {
  // Remove ASCII control chars (e.g. GS1 FNC1 / \u001d) and trim surrounding whitespace
  return text.replace(/[\x00-\x1F\x7F]+/g, '').trim();
}

export function isChassisBarcode(code: string): boolean {
  const compact = stripBarcodeControlChars(code).replace(/[\s-]+/g, '');
  return /^MAT[A-Z0-9]{8,}$/i.test(compact);
}

export function isVehicleRegCode(code: string): boolean {
  const clean = stripBarcodeControlChars(code).replace(
    /[০-৯]/g,
    (d) => '0123456789'['০১২৩৪৫৬৭৮৯'.indexOf(d)],
  );
  if (!clean) return false;
  // Bangla vehicle plate text (contains Bangla letters + 2-4 digit series/number)
  if (/[\u0980-\u09FF]/.test(clean) && /\d{2}[\s-]+\d{4}/.test(clean)) {
    return true;
  }
  // English BRTA plate (e.g. DHAKA METRO-TA-13-9250, DM-TA-12-8101, CM-DHA-81-4951, NILPHAMARI-TA-11-0019, TA-13-9250, 13-9250)
  return (
    /(?:metro|dhaka|chatta|chattogram|rajshahi|khulna|rangpur|sylhet|barishal|gazipur|narayanganj|comilla|cumilla|bogura|bogra|jessore|jashore|jhenaidah|nilphamari|dinajpur|panchagar|mymensingh|tangail|faridpur|kushtia|pabna|sirajganj|noakhali|feni|cox|\b(?:dm|cm|rm|km|sm|bm|gm)\b)[\s-]*[a-z]{1,4}[\s-]*\d{2}[\s-]*\d{4}/i.test(
      clean,
    ) ||
    /^(?:[a-z]{1,4}[\s-]+)?\d{2}[\s-]+\d{4}$/i.test(clean)
  );
}

function normalizeBarcodeSegment(
  segment: string,
): {
  code: string;
  kind:
    | 'barcode_tmgo'
    | 'barcode_chassis'
    | 'vehicle_reg'
    | 'barcode_last12'
    | 'plain';
} {
  const clean = stripBarcodeControlChars(segment);
  if (!clean) {
    return { code: '', kind: 'plain' };
  }

  // Strip optional AIM symbology prefix like ]C1 when checking prefixes
  const withoutAimPrefix = clean.replace(/^\][A-Za-z][0-9]/, '').trim();
  const compactWithoutAim = withoutAimPrefix.replace(/\s+/g, '');

  // Vehicle Chassis / VIN format: starts with MAT (typically 17 chars, e.g. MAT466430T1R21660)
  if (/^MAT[A-Z0-9]{14}/i.test(compactWithoutAim)) {
    const exact17 = compactWithoutAim.match(/^MAT[A-Z0-9]{14}/i)?.[0];
    return {
      code: (exact17 || compactWithoutAim).toUpperCase(),
      kind: 'barcode_chassis',
    };
  }
  if (/^MAT[A-Z0-9]{5,}$/i.test(compactWithoutAim)) {
    return {
      code: compactWithoutAim.toUpperCase(),
      kind: 'barcode_chassis',
    };
  }

  // Preserve full Bangladeshi Vehicle Registration Number (Bangla or English)
  if (isVehicleRegCode(clean)) {
    return {
      code: /[\u0980-\u09FF]/.test(clean) ? clean : clean.toUpperCase(),
      kind: 'vehicle_reg',
    };
  }

  if (/^TMGO/i.test(clean)) {
    return { code: clean.toUpperCase(), kind: 'barcode_tmgo' };
  }
  if (/^TMGO/i.test(withoutAimPrefix)) {
    return { code: withoutAimPrefix.toUpperCase(), kind: 'barcode_tmgo' };
  }

  // Strip AIM prefix like ]C1 or extra leading characters: take last 12 characters if length > 12
  const compact = clean.replace(/\s+/g, '');
  if (compact.length > 12) {
    return { code: compact.slice(-12), kind: 'barcode_last12' };
  }

  return { code: clean, kind: 'plain' };
}

export function parseScannedItemCode(rawText: string): ParsedScanCode {
  const cleaned = stripBarcodeControlChars(rawText);
  if (!cleaned) {
    return { itemCode: '', rawText, sourceKind: 'plain' };
  }

  // QR Code format: ...#itemCode#description
  if (cleaned.includes('#')) {
    const parts = cleaned.split('#');
    while (parts.length >= 3 && parts[parts.length - 1].trim() === '') {
      parts.pop();
    }

    if (parts.length >= 2) {
      const rawDesc = parts[parts.length - 1].trim();
      const rawCodePart = parts[parts.length - 2].trim();
      if (rawCodePart) {
        const normalized = normalizeBarcodeSegment(rawCodePart);
        return {
          itemCode: normalized.code || rawCodePart,
          ...(rawDesc ? { scannedDescription: rawDesc } : {}),
          rawText,
          sourceKind:
            normalized.kind === 'barcode_chassis' ||
            normalized.kind === 'vehicle_reg'
              ? normalized.kind
              : 'qr_delimited',
        };
      }
    }
  }

  // Barcode format:
  // - Starts with MAT -> keep full 17-char vehicle chassis number (e.g. MAT466430T1R21660)
  // - Vehicle Reg No -> keep full plate string (e.g. DHAKA METRO-TA-13-9250)
  // - Starts with TMGO -> keep full code (e.g. TMGOEOCH4015EX)
  // - Otherwise -> take last 12 characters (e.g. ]C1278609139908 -> 278609139908)
  const normalized = normalizeBarcodeSegment(cleaned);
  return {
    itemCode: normalized.code,
    rawText,
    sourceKind: normalized.kind,
  };
}
