import type { Connection } from "@muse-code/sdk";

/** Retain the first refusal for this request, including if Pi becomes clean
 * again before an adopter-level retry. A new request gets a new guard. */
export function latchMuseAdmission(check: () => void): () => void {
  let refusal: { error: unknown } | undefined;
  return () => {
    if (refusal) throw refusal.error;
    try { check(); }
    catch (error) { refusal = { error }; throw error; }
  };
}

/** MSP carries JSON, not Pi options. Materialize nested getters/toJSON before
 * admission; the SDK receives only the resulting plain data. */
function plain(params: Record<string, unknown> | undefined) {
  return params === undefined ? undefined : JSON.parse(JSON.stringify(params));
}

/** The official SDK owns its private write queue and local child stdio. Its
 * public send call is our boundary; we cannot redirect that pipe or pass Pi
 * header values to it. Disable internal retries (including Session's commands)
 * so any new attempt enters through this same boundary. */
export function guardMuseConnection(connection: Connection, check: () => void): Connection {
  const sendRequest = connection.request.bind(connection);
  const sendCommand = connection.command.bind(connection);
  const request: Connection["request"] = async (method, params) => {
    const body = plain(params);
    check();
    return sendRequest(method, body);
  };
  const command: Connection["command"] = async (method, params, options) => {
    const body = plain(params);
    const init = { commandId: options?.commandId, maxAttempts: 1 };
    check();
    return sendCommand(method, body, init);
  };
  // Session takes a Connection on its public constructor and may itself send
  // approval/decide. Forward its public methods without changing the original
  // Connection or teaching the tether to own the SDK's transport internals.
  return new Proxy(connection, { get(target, key) {
    if (key === "request") return request;
    if (key === "command") return command;
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
