// Minimal SOAP 1.1 helpers for n11's ProductService (ürün soru-cevap servisi). n11 publishes the
// WSDL at https://api.n11.com/ws/productService.wsdl; only the few elements we read are parsed,
// with plain string scanning (no regex backtracking on marketplace input).

export const N11_SOAP_NAMESPACE = "http://www.n11.com/ws/schemas";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

export const escapeXml = (v: string) => v.replace(/[&<>"']/g, (c) => ESCAPES[c]);

const NAMED: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

export function decodeXml(v: string): string {
  return v.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (whole, ref: string) => {
    if (ref.startsWith("#x")) return safeCodePoint(parseInt(ref.slice(2), 16), whole);
    if (ref.startsWith("#")) return safeCodePoint(parseInt(ref.slice(1), 10), whole);
    return NAMED[ref] ?? whole;
  });
}

function safeCodePoint(cp: number, fallback: string) {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : fallback;
}

/** A child element written as `<name>value</name>`; nested objects become nested elements. */
export type XmlValue = string | number | undefined | { [key: string]: XmlValue };

function element(name: string, value: XmlValue): string {
  if (value === undefined) return "";
  if (typeof value === "object") {
    return `<${name}>${Object.entries(value)
      .map(([k, v]) => element(k, v))
      .join("")}</${name}>`;
  }
  return `<${name}>${escapeXml(String(value))}</${name}>`;
}

export function soapEnvelope(operation: string, body: Record<string, XmlValue>): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sch="${N11_SOAP_NAMESPACE}">` +
    `<soapenv:Header/><soapenv:Body>${element(`sch:${operation}`, body)}</soapenv:Body></soapenv:Envelope>`
  );
}

/** Drops namespace prefixes from tag names (`<ns3:result>` → `<result>`), so lookups are by local name. */
export function stripPrefixes(xml: string): string {
  return xml.replace(/<(\/?)[A-Za-z_][\w.-]{0,63}:/g, "<$1");
}

/** Raw inner XML of every `<tag>…</tag>` in `xml` (non-overlapping, in order). */
export function xmlBlocks(xml: string, tag: string): string[] {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const start = xml.indexOf(open, from);
    if (start < 0) return out;
    const end = xml.indexOf(close, start + open.length);
    if (end < 0) return out;
    out.push(xml.slice(start + open.length, end));
    from = end + close.length;
  }
}

/** Decoded text of the first `<tag>` in `xml`, or "" when it is missing or empty. */
export function xmlText(xml: string, tag: string): string {
  const [first] = xmlBlocks(xml, tag);
  return first === undefined ? "" : decodeXml(first).trim();
}
