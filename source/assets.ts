import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { brotliCompress, gzip, constants } from "node:zlib";
import { promisify } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";

const compress = promisify(brotliCompress), gz = promisify(gzip);
const brotli = (bytes: Buffer) => compress(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
type Asset = { bytes: Buffer; hash: string; compressed: Map<string, Promise<Buffer>> };

/** Only explicit, credential-free application assets are cacheable. Hashes cover
 * the served bytes; HTML/API responses never inherit this policy. */
export class AssetResponses {
  private cache = new Map<string, Asset>();
  private routes: Map<string, string[]>;
  constructor(routes: Map<string, string[]>) { this.routes = routes; }
  // @relation(RF-SW-FLOOR-077, scope=range_start, role=Implementation)
  private async load(path: string): Promise<Asset> {
    const route = this.routes.get(path);
    if (!route) throw new Error("Unknown asset");
    const bytes = await readFile(new URL(route[0], import.meta.url));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const existing = this.cache.get(path);
    if (existing?.hash === hash) return existing;
    const asset = { bytes, hash, compressed: new Map<string, Promise<Buffer>>() };
    this.cache.set(path, asset);
    return asset;
  }
  async html(content: Buffer) {
    let text = content.toString("utf8");
    for (const path of new Set(text.match(/\/assets\/[a-zA-Z0-9.-]+/g) ?? [])) {
      const asset = await this.load(path);
      text = text.replaceAll(`"${path}"`, `"${path}?v=${asset.hash}"`);
    }
    return Buffer.from(text);
  }
  async send(path: string, request: IncomingMessage, response: ServerResponse) {
    const asset = await this.load(path);
    const version = new URL(request.url!, "http://localhost").searchParams.get("v");
    response.setHeader("Cache-Control", version === asset.hash
      ? "public, max-age=31536000, immutable" : "public, max-age=0, must-revalidate");
    const etag = `W/"${asset.hash}"`;
    response.setHeader("ETag", etag);
    response.setHeader("Vary", "Accept-Encoding");
    if (request.headers["if-none-match"]?.split(/\s*,\s*/).includes(etag)) {
      response.writeHead(304); response.end(); return;
    }
    // @relation(RF-SW-FLOOR-077, scope=range_end)
    const encoding = acceptedEncoding(request);
    let bytes = asset.bytes;
    if (encoding) {
      let compressed = asset.compressed.get(encoding);
      if (!compressed) {
        compressed = encoding === "br" ? brotli(bytes) : gz(bytes);
        asset.compressed.set(encoding, compressed);
      }
      bytes = await compressed;
      response.setHeader("Content-Encoding", encoding);
    }
    response.writeHead(200, { "Content-Type": this.routes.get(path)![1], "Content-Length": bytes.length });
    // @relation(RF-SW-FLOOR-079, scope=line, role=Implementation)
    response.end(request.method === "HEAD" ? undefined : bytes);
  }
}
function acceptedEncoding(request: IncomingMessage) {
  const accepted = new Map((request.headers["accept-encoding"] ?? "").split(",").map(part => {
    const [encoding, quality] = part.trim().split(/;\s*q=/);
    return [encoding, quality === undefined ? 1 : Number(quality)] as const;
  }));
  return (accepted.get("br") ?? 0) > 0 ? "br" : (accepted.get("gzip") ?? 0) > 0 ? "gzip" : null;
}
/** Async compression, not a synchronous zlib task on the HTTP event loop. */
export async function sendBytes(request: IncomingMessage, response: ServerResponse, status: number,
  content: Buffer, type: string) {
  try {
    const encoding = content.length >= 1024 ? acceptedEncoding(request) : null;
    response.setHeader("Vary", "Accept-Encoding");
    if (encoding) {
      content = await (encoding === "br" ? brotli(content) : gz(content));
      response.setHeader("Content-Encoding", encoding);
    }
    response.writeHead(status, { "Content-Type": type, "Content-Length": content.length });
    // @relation(RF-SW-FLOOR-079, scope=line, role=Implementation)
    response.end(request.method === "HEAD" ? undefined : content);
  } catch {
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
}
