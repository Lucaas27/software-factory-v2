import { headers } from "next/headers";
import { getAuthHttp } from "./singleton";

/** The signed-in identity for the page being rendered, or null. */
export async function pageIdentity() {
  // The whole header set goes along so local mode can tell a request from this machine from one via a proxy.
  const incoming = await headers();
  const request = new Request("https://factory.invalid/", { headers: new Headers(incoming) });

  return getAuthHttp().authenticate(request);
}
