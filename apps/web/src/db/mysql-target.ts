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
