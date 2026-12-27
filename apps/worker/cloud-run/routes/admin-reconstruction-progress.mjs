/**
 * GET /api/v1/admin/reconstruction-progress on the PostgreSQL origin (GCP,
 * C-ADMIN).
 *
 * d43c8f92 handleAdminReconstructionProgress in access mode: GET only; the
 * query is either empty or exactly one `detail=preparation` pair, else 400
 * BODY_INVALID; then, in typed storage mode, readStorageCommunityProgress over
 * the analytics database's incremental graph pipeline (refresh lanes, model
 * publications, graph results, selection and checkpoints).
 *
 * The admin composition binds postgres-admin-reconstruction-progress.ts:
 * v4 describes the journal, cursor, queued days, publication heads and last
 * recorded full refresh in one bounded read-only snapshot. GCP has no
 * incremental lanes/checkpoints or observable active execution; these remain
 * explicitly unavailable. Query-free and detail=preparation reads have the
 * same v4 shape. Opt-in freshness=v1 adds v5 aggregate freshness evidence.
 * An absent custom reader or a failed snapshot answers 503
 * BACKEND_STORAGE_UNAVAILABLE after authorization and query validation.
 */

import { ApiError } from "../../src/errors.ts";
import {
  adminFamilyDispatcher,
  adminOk,
  assertAdminFamilyDeps,
  assertAdminMethod,
  familyClock,
  optionalFunction,
  requireAdminIdentity,
} from "./admin-route-support.mjs";

export const ADMIN_RECONSTRUCTION_PROGRESS_PATHNAMES = Object.freeze([
  "/api/v1/admin/reconstruction-progress",
]);

/** deps.admin.readReconstructionProgress({nowEpoch, includePreparation, includeFreshness}) -> body, optional. */
export function createAdminReconstructionProgressDispatch(deps) {
  assertAdminFamilyDeps("admin_reconstruction_progress", deps);
  const readReconstructionProgress = optionalFunction("admin_reconstruction_progress",
    "readReconstructionProgress", deps.admin?.readReconstructionProgress);
  const clock = familyClock(deps);
  return adminFamilyDispatcher(deps, async (request) => {
    requireAdminIdentity(deps, request);
    assertAdminMethod(request, "GET");
    const params = [...new URL(request.url).searchParams];
    const includePreparation = (params.length === 1 || params.length === 2)
      && params[0]?.[0] === "detail" && params[0]?.[1] === "preparation";
    const includeFreshness = includePreparation && params.length === 2
      && params[1]?.[0] === "freshness" && params[1]?.[1] === "v1";
    if (params.length !== 0 && (!includePreparation || (params.length === 2 && !includeFreshness))) throw new ApiError(400, "BODY_INVALID");
    if (readReconstructionProgress === undefined) {
      throw new ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
    }
    return adminOk(await readReconstructionProgress({ nowEpoch: clock(), includePreparation,
      ...(includeFreshness ? { includeFreshness } : {}) }));
  });
}
