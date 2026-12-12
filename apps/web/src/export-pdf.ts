/**
 * Minimal PDF 1.4 writer for the image export: one page that shows one raster image, written
 * without any library. The image is an 8-bit RGB image XObject with FlateDecode (zlib), which is
 * what `CompressionStream("deflate")` and Node's `zlib.deflateSync` produce. The PDF is a RASTER
 * of the diagram (the same pixels as the PNG export): text and shapes are not vector objects and
 * cannot be selected or searched. Vector PDF is not implemented.
 *
 * Pure: no DOM, no clock. The compressor is injected so that Node tests use `node:zlib` and the
 * browser uses `browserDeflate`.
 */

/** Compress bytes to zlib (RFC 1950) format. */
export type Deflate = (data: Uint8Array) => Uint8Array | Promise<Uint8Array>;

export interface PdfRaster {
  width: number;
  height: number;
  /** width * height * 3 bytes, rows top to bottom, R G B. */
  rgb: Uint8Array;
}

export interface PdfOptions {
  /** Page width in points (1/72 inch). */
  pageWidth: number;
  /** Page height in points. */
  pageHeight: number;
  deflate: Deflate;
  /** Document title (any text). */
  title?: string;
  /** Subject line, e.g. the attribution notice. */
  subject?: string;
}

/** PDF 1.4 limit for a page side, in points. */
export const PDF_MAX_PAGE = 14400;

/** Drop the alpha channel of RGBA pixels (the export canvas is opaque). */
export function rgbaToRgb(rgba: ArrayLike<number>): Uint8Array {
  const n = Math.floor(rgba.length / 4);
  const out = new Uint8Array(n * 3);
  for (let i = 0, j = 0, k = 0; i < n; i++, j += 4, k += 3) {
    out[k] = rgba[j]!;
    out[k + 1] = rgba[j + 1]!;
    out[k + 2] = rgba[j + 2]!;
  }
  return out;
}

/** Page size in points for an image, at most `PDF_MAX_PAGE` per side, aspect ratio kept. */
export function pdfPageSize(
  widthPx: number,
  heightPx: number,
  pxPerPoint: number,
): { width: number; height: number } {
  const k = Math.min(
    1,
    PDF_MAX_PAGE / (widthPx / pxPerPoint),
    PDF_MAX_PAGE / (heightPx / pxPerPoint),
  );
  return {
    width: Math.max(1, (widthPx / pxPerPoint) * k),
    height: Math.max(1, (heightPx / pxPerPoint) * k),
  };
}

const num = (v: number): string => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};

/** ASCII bytes of a string that is known to be ASCII. */
const ascii = (s: string): Uint8Array => {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0x7f;
  return b;
};

/** A PDF text string: UTF-16BE hex with a byte-order mark, so any character is safe. */
export function pdfTextString(text: string): string {
  let hex = "FEFF";
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, "0");
  return `<${hex.toUpperCase()}>`;
}

/** Build the PDF file. */
export async function buildPdf(image: PdfRaster, options: PdfOptions): Promise<Uint8Array> {
  if (image.width < 1 || image.height < 1 || image.rgb.length !== image.width * image.height * 3)
    throw new Error("PDF export: the image size does not match its pixel data.");
  const w = Math.min(PDF_MAX_PAGE, Math.max(1, options.pageWidth));
  const h = Math.min(PDF_MAX_PAGE, Math.max(1, options.pageHeight));
  const data = await options.deflate(image.rgb);
  const content = ascii(`q\n${num(w)} 0 0 ${num(h)} 0 0 cm\n/Im0 Do\nQ\n`);

  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let pos = 0;
  const push = (b: Uint8Array): void => {
    parts.push(b);
    pos += b.length;
  };
  const text = (s: string): void => push(ascii(s));
  const object = (id: number, dict: string, stream?: Uint8Array): void => {
    offsets[id] = pos;
    text(`${id} 0 obj\n`);
    if (stream) {
      text(`<< ${dict} /Length ${stream.length} >>\nstream\n`);
      push(stream);
      text(`\nendstream\nendobj\n`);
    } else {
      text(`<< ${dict} >>\nendobj\n`);
    }
  };

  text("%PDF-1.4\n");
  // a comment with high bytes marks the file as binary for transfer tools
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  object(1, "/Type /Catalog /Pages 2 0 R");
  object(2, "/Type /Pages /Kids [3 0 R] /Count 1");
  object(
    3,
    `/Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(w)} ${num(h)}] /Resources << /XObject << /Im0 5 0 R >> /ProcSet [/PDF /ImageC] >> /Contents 4 0 R`,
  );
  object(4, "", content);
  object(
    5,
    `/Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
    data,
  );
  object(
    6,
    `/Producer ${pdfTextString("ArchFlow AI")}` +
      (options.title !== undefined ? ` /Title ${pdfTextString(options.title)}` : "") +
      (options.subject !== undefined ? ` /Subject ${pdfTextString(options.subject)}` : ""),
  );
  const xref = pos;
  text(`xref\n0 7\n0000000000 65535 f \n`);
  for (let id = 1; id <= 6; id++) text(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  text(`trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(pos);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** zlib compression with the browser's `CompressionStream` (no library). */
export const browserDeflate: Deflate = async (data) => {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};
