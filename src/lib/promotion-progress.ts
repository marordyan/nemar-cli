/** How far the move of a staged dataset to public storage is, in the words the approval and `publish status` share. */

import { formatBytesCli } from "../../shared/bytes.js";
import type { PromotionProgress } from "./api/publish.js";
import { plain } from "./terminal-text.js";

/** The numbers are the server's, so they pass `plain` like every network string. */
export function promotionAmounts(
  done: PromotionProgress["done"],
  total: PromotionProgress["total"],
): string {
  const amount = (n: PromotionProgress["done"]) =>
    `${plain(String(n.objects))} files, ${plain(formatBytesCli(n.bytes))}`;
  return `${amount(done)}${total === null ? "" : ` of ${amount(total)}`}`;
}
