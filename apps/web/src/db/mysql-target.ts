/** Who an address logs in as, or undefined when that can't be read. */
export function mysqlUser(address: string | undefined) {
  try {
    return decodeURIComponent(new URL(address ?? "").username);
  } catch {
    return undefined;
  }
}

// URL leaves the default MySQL port empty when it is omitted.
export function sameMysqlTarget(left: URL, right: URL) {
  return (
    left.protocol === "mysql:" &&
    right.protocol === "mysql:" &&
    left.hostname === right.hostname &&
    (left.port || "3306") === (right.port || "3306") &&
    left.pathname === right.pathname
  );
}
