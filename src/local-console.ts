interface RequestIdentity { host?: string; origin?: string; contentType?: string }

export function rejectConsoleRequest(method: string | undefined, request: RequestIdentity, port: number): string | undefined {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!allowedHosts.has(request.host ?? "")) return "Host 不是本机控制台";
  if (request.origin && !allowedHosts.has(request.origin.replace(/^https?:\/\//, ""))) return "请求不是从控制台页面发出的";
  if ((method === "POST" || method === "DELETE") && !(request.contentType ?? "").startsWith("application/json")) return "只接受 application/json";
  return undefined;
}
