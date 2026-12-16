// The run-file limit also fits Flue's 14 MiB base64 attachment ceiling.
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
export const PDF_TOO_LARGE = "larger than the 10 MiB PDF limit";

/**
 * Reject obvious corruption without expanding untrusted PDF streams in the
 * worker. Both classic xref tables and cross-reference streams are legal.
 * Rendering, page decoding and provider-specific limits remain provider-side.
 */
export function pdfReadProblem(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength > MAX_PDF_BYTES) return PDF_TOO_LARGE;
  const pdf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = /startxref\s+(\d+)\s+%%EOF\s*$/u.exec(
    pdf.subarray(-1024).toString("latin1"),
  );
  const offset = Number(end?.[1]);
  const invalid = "invalid or incomplete PDF";
  if (
    !/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/u.test(
      pdf.subarray(0, 10).toString("latin1"),
    ) ||
    !(offset > 0 && offset < pdf.length)
  )
    return invalid;
  const xref = pdf.subarray(offset).toString("latin1");
  // In linearized files startxref points to the first-page xref. The
  // subsequent main trailer may have neither /Root nor /Encrypt.
  const trailer = xref.startsWith("xref")
    ? xref.slice(xref.indexOf("trailer"), xref.indexOf("startxref"))
    : (xref.split(/\bstream\b/u, 1)[0] ?? "");
  if (
    !/^(?:trailer\s*<<|\d+\s+\d+\s+obj\s*<<)/u.test(trailer) ||
    (!trailer.startsWith("trailer") && !/\/Type\s*\/XRef\b/u.test(trailer)) ||
    !/\/Root\s+\d+\s+\d+\s+R\b/u.test(trailer)
  )
    return invalid;
  if (/\/Encrypt\b/u.test(trailer)) return "encrypted PDF";
  return undefined;
}
