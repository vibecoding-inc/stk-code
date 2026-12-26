// Session JWT and Gateway Bearer secret authentication helpers.

import { json_response, extract_bearer, constant_time_equal } from "./http.mjs";
import { verify_jwt } from "./jwt.mjs";

export async function authenticate_session(request, env) {
  if (!env.JWT_SECRET) {
    return {error: json_response({error: "JWT_SECRET is not configured."}, 503)};
  }
  let token = extract_bearer(request);
  if (!token) {
    return {error: json_response({error: "Missing Bearer session token."}, 401)};
  }
  let claims = await verify_jwt(token, env.JWT_SECRET);
  if (!claims || !claims.sub || !claims.scope_type || !claims.scope_id) {
    return {error: json_response({error: "Invalid or expired session token."}, 401)};
  }
  return {claims};
}

export function authenticate_gateway(request, env) {
  if (!env || !env.GATEWAY_API_SECRET) {
    return {error: json_response({error: "GATEWAY_API_SECRET is not configured."}, 503)};
  }
  let token = extract_bearer(request);
  if (!token || !constant_time_equal(token, env.GATEWAY_API_SECRET)) {
    return {error: json_response({error: "Unauthorized gateway token."}, 401)};
  }
  return {ok: true};
}
