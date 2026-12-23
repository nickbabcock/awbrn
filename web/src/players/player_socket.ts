import { getRequestSession } from "#/auth/auth.server.ts";
import { signedOutUpgrade } from "#/auth/socket_session.ts";
import { BUILD_ID, unnamedBuildUpgrade } from "#/build_id.ts";
import { getPlayerStub } from "./player_service.ts";

/**
 * Hand a player's socket to their own durable object, or refuse it here.
 *
 * A page that names no build is refused first, before its session is looked
 * up or the object woken. `host` is the build this worker runs. A page that
 * names another build is the object's to tell, as it runs one build.
 *
 * There is no id in the path: the object is named after the session this
 * worker has just checked, so a player can only ever reach their own.
 */
export async function forwardPlayerSocket(request: Request, host = BUILD_ID): Promise<Response> {
  const unnamed = unnamedBuildUpgrade(host, request);
  if (unnamed !== null) return unnamed;

  const session = await getRequestSession(request);
  if (!session) {
    return signedOutUpgrade();
  }
  return getPlayerStub(session.user.id).fetch(request);
}
