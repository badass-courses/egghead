import type { Pool } from "mysql2/promise";

/** The site's logins as on live: its own can only read, and the list has a second one. `admin`
 * is the test's root pool on `address`, for what the site itself must never do. */
export async function useSiteLogins(admin: Pool, address: string) {
  const login = async (user: string, rights: string) => {
    const url = new URL(address);
    await admin.query("CREATE USER IF NOT EXISTS ?@'%' IDENTIFIED BY 'synthetic'", [user]);
    await admin.query(`GRANT ${rights} ON ??.* TO ?@'%'`, [url.pathname.slice(1), user]);
    url.username = user;
    url.password = "synthetic";
    return url.href;
  };
  process.env["DATABASE_URL"] = await login("site_reader", "SELECT");
  process.env["MARKETING_LIST_DATABASE_URL"] = await login(
    "marketing_list",
    "SELECT, INSERT, UPDATE, DELETE",
  );
}
