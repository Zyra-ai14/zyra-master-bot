import { createHash, timingSafeEqual } from "node:crypto";

export function stagingTesterAccess(env) {
  if (env.RAILWAY_ENVIRONMENT_NAME !== "staging") return undefined;
  const entries = env.STAGING_TESTER_DIGESTS?.split(",").map(value => value.trim()) ?? [];
  if (entries.length === 0 || entries.length > 32 || entries.some(value => !/^[a-f0-9]{64}$/.test(value))) {
    throw new Error("Staging requires STAGING_TESTER_DIGESTS containing SHA-256 tester credential digests.");
  }
  const allowed = entries.map(value => Buffer.from(value, "hex"));

  return (req, res, next) => {
    res.set("Cache-Control", "private, no-store").vary("Authorization");
    const authorization = req.get("Authorization") ?? "";
    const encoded = /^Basic ([A-Za-z0-9+/]{1,512}={0,2})$/i.exec(authorization)?.[1];
    if (encoded) {
      const presented = createHash("sha256").update(Buffer.from(encoded, "base64")).digest();
      let matches = 0;
      for (const digest of allowed) matches |= Number(timingSafeEqual(presented, digest));
      if (matches) return next();
    }
    res.set("WWW-Authenticate", 'Basic realm="Zyra staging", charset="UTF-8"');
    return res.status(401).type("text").send("Tester authentication required.");
  };
}
