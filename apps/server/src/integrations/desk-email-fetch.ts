import type * as T from "@vanr/contract";
import { type FetchedMessage, IMAP_MAX_REPLY_BYTES, type ImapClient } from "./imap";
import {
  alignMailAttachments,
  type ParsedMail,
  type ParsedMailWithAttachments,
  parseMailWithAttachments,
} from "./mime";

export const IMAP_FETCH_MAX_BYTES = 5 * 1024 * 1024;
export const IMAP_TRUNCATED_ATTACHMENT_ERROR = "Email exceeded the 5 MB fetch limit; attachment truncated";
const IMAP_FETCH_RESERVE_BYTES = 8 * 1024 * 1024;
const IMAP_FETCH_MSG_OVERHEAD_BYTES = 256 * 1024;

export const IMAP_FETCH_CHUNK_SIZE = Math.max(
  1,
  Math.floor(
    (IMAP_MAX_REPLY_BYTES - IMAP_FETCH_RESERVE_BYTES) /
      (IMAP_FETCH_MAX_BYTES + 1 + IMAP_FETCH_MSG_OVERHEAD_BYTES),
  ),
);

export async function fetchImapMessagesChunked(
  imap: Pick<ImapClient, "fetch">,
  uids: readonly number[],
  maxBytes = IMAP_FETCH_MAX_BYTES,
): Promise<FetchedMessage[]> {
  if (uids.length === 0) return [];
  const out: FetchedMessage[] = [];
  for (let i = 0; i < uids.length; i += IMAP_FETCH_CHUNK_SIZE) {
    const chunk = uids.slice(i, i + IMAP_FETCH_CHUNK_SIZE);
    out.push(...(await imap.fetch(chunk, maxBytes + 1)));
  }
  return out;
}

export function sanitizeQuotedBareEolForMime(buf: Buffer): Buffer {
  if (buf.length < 2 || buf[0] === 0x0a || (buf[0] === 0x0d && buf[1] === 0x0a)) return buf;
  const crlfEnd = buf.indexOf("\r\n\r\n");
  const lfEnd = buf.indexOf("\n\n");
  const useCrlf =
    crlfEnd !== -1 && (lfEnd === -1 || crlfEnd < lfEnd)
      ? true
      : lfEnd !== -1
        ? buf.subarray(0, lfEnd).includes("\r\n")
        : buf.includes("\r\n");
  if (!useCrlf) return buf;
  const sep = crlfEnd !== -1 ? crlfEnd : buf.length;
  let copy: Buffer | null = null;
  let depth = 0;
  let inQuote = false;
  let inLiteral = false;
  const skipQuotedPair = (i: number): number => {
    const next = buf[i + 1];
    if (next === 0x0d && buf[i + 2] === 0x0a) {
      return buf[i + 3] === 0x20 || buf[i + 3] === 0x09 ? i + 3 : i;
    }
    if (next === 0x0a || next === 0x0d) {
      if (!copy) copy = Buffer.from(buf);
      copy[i + 1] = 0x20;
    }
    return i + 1;
  };
  for (let i = 0; i < sep; i++) {
    const b = buf[i];
    if (b === 0x0d && buf[i + 1] === 0x0a) {
      const next = buf[i + 2];
      if (next !== 0x20 && next !== 0x09) {
        depth = 0;
        inQuote = false;
        inLiteral = false;
      }
      i++;
      continue;
    }
    if (depth > 0) {
      if (b === 0x5c && i + 1 < sep) i = skipQuotedPair(i);
      else if (b === 0x28) depth++;
      else if (b === 0x29) depth--;
    } else if (inQuote) {
      if (b === 0x5c && i + 1 < sep) i = skipQuotedPair(i);
      else if (b === 0x22) inQuote = false;
    } else if (inLiteral) {
      if (b === 0x5c && i + 1 < sep) i = skipQuotedPair(i);
      else if (b === 0x5d) inLiteral = false;
    } else if (b === 0x22) {
      inQuote = true;
    } else if (b === 0x5b) {
      inLiteral = true;
    } else if (b === 0x28) {
      depth = 1;
    }
  }
  return copy ?? buf;
}

export async function parseFetchedEmail(
  raw: Buffer,
): Promise<{ raw: string; mail: ParsedMailWithAttachments; truncated: boolean }> {
  const truncated = raw.length > IMAP_FETCH_MAX_BYTES;
  const bounded = truncated ? raw.subarray(0, IMAP_FETCH_MAX_BYTES) : raw;
  const mail = await parseMailWithAttachments(sanitizeQuotedBareEolForMime(bounded));
  return { raw: bounded.toString("latin1"), mail, truncated };
}

export function resolveMailAttachments(
  mail: ParsedMail | ParsedMailWithAttachments,
  truncated?: boolean,
): { attachments: T.DeskAttachment[]; inlineBlobs?: (Uint8Array | null)[] } {
  const aligned = alignMailAttachments(mail);
  if (!truncated) return aligned;
  const attachments: T.DeskAttachment[] = aligned.attachments.map((att) => ({
    ...att,
    mediaStatus: "failed",
    mediaError: IMAP_TRUNCATED_ATTACHMENT_ERROR,
  }));
  return { attachments, inlineBlobs: attachments.map(() => null) };
}
