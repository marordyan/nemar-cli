import { z } from "zod";
import { zValidator } from "../../middleware/validator";
import { VERSION_TAG, deleteVersionTag } from "../../services/version-tag-delete";
import type { AdminRouter } from "./shared";

const schema = z.object({
  tag: z.string().regex(VERSION_TAG).optional(),
  dry_run: z.boolean().default(true),
  reason: z.string().min(1).optional(),
});

export function registerVersionTagRoutes(admin: AdminRouter): void {
  admin.post(
    "/datasets/:id/version-tag/delete",
    zValidator("json", schema, (result, c) => {
      if (!result.success) {
        const why = result.error.issues
          .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
          .join("; ");
        return c.json({ error: `Invalid request body: ${why}` }, 400);
      }
    }),
    async (c) => {
      const datasetId = c.req.param("id");
      const { tag, reason, dry_run: dryRun } = c.req.valid("json");
      const options = dryRun
        ? { dryRun, tag }
        : tag && reason
          ? { dryRun, tag, reason, actorUserId: c.get("user").id }
          : null;
      if (!options) {
        return c.json(
          { error: "tag and reason are required to execute a version tag deletion" },
          400,
        );
      }
      const result = await deleteVersionTag(c.env, datasetId, options);
      return c.json(result.body, result.status);
    },
  );
}
