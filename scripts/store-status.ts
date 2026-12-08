// Read-only App Store Connect status inspector for Plain Translate (iOS).
// Credentials are injected by `just verify-ios` via SOPS and temporary files;
// never log credentials or JWTs.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const APP_BUNDLE_ID = process.env.APP_BUNDLE_ID || "cc.ricky9w.plaintranslate";
const EXT_BUNDLE_ID = process.env.EXT_BUNDLE_ID || `${APP_BUNDLE_ID}.Extension`;

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing credential input: ${name}`);
  return value;
};

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const payload = `${encode({ alg: "ES256", kid: required("ASC_KEY_ID"), typ: "JWT" })}.${encode({
  iss: required("ASC_ISSUER_ID"),
  iat: now,
  exp: now + 600,
  aud: "appstoreconnect-v1",
})}`;
const key = createPrivateKey(readFileSync(required("ASC_PRIVATE_KEY_PATH")));
const token = `${payload}.${sign("sha256", Buffer.from(payload), {
  key,
  dsaEncoding: "ieee-p1363",
}).toString("base64url")}`;

type Resource = { id: string; attributes: Record<string, unknown> };

async function apple(
  path: string,
  query: Record<string, string> = {},
): Promise<{ data: Resource | Resource[] | null }> {
  const url = new URL(`https://api.appstoreconnect.apple.com/v1/${path}`);
  url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`App Store Connect API failed (${response.status}) at ${path}`);
  }
  return response.json();
}

const bundleIds = (await apple("bundleIds", { "filter[identifier]": APP_BUNDLE_ID })).data;
const foundBundleIds = Array.isArray(bundleIds)
  ? bundleIds.map((item) => String(item.attributes.identifier))
  : [];

console.log(`Bundle ID ${APP_BUNDLE_ID}: ${foundBundleIds.includes(APP_BUNDLE_ID) ? "REGISTERED" : "MISSING"}`);
console.log(`Bundle ID ${EXT_BUNDLE_ID}: ${foundBundleIds.includes(EXT_BUNDLE_ID) ? "REGISTERED" : "MISSING"}`);

const apps = (await apple("apps", { "filter[bundleId]": APP_BUNDLE_ID })).data;
if (!Array.isArray(apps) || apps.length === 0) {
  console.log(`App Store Connect App (${APP_BUNDLE_ID}): NOT CREATED YET`);
  process.exit(0);
}

const app = apps[0];
console.log(`App Store Connect App: ${app.attributes.name} (id=${app.id}, sku=${app.attributes.sku})`);

const targetBuild = process.argv[2];
const buildQuery: Record<string, string> = {
  "filter[app]": app.id,
  sort: "-uploadedDate",
  limit: "5",
};
if (targetBuild) {
  buildQuery["filter[version]"] = targetBuild;
}

const builds = (await apple("builds", buildQuery)).data;
if (!Array.isArray(builds) || builds.length === 0) {
  console.log("Builds: none uploaded yet");
} else {
  for (const build of builds) {
    let betaState: unknown = "NONE";
    try {
      const beta = (await apple(`builds/${build.id}/buildBetaDetail`)).data;
      if (beta && !Array.isArray(beta)) {
        betaState = beta.attributes?.internalBuildState ?? "UNKNOWN";
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (!msg.includes("(404)")) {
        throw err;
      }
      betaState = "NONE";
    }
    console.log(
      `Build ${build.attributes.version}: processing=${build.attributes.processingState}, expired=${build.attributes.expired}, testflight=${betaState}`,
    );
  }
}

const versions = (
  await apple(`apps/${app.id}/appStoreVersions`, {
    "filter[platform]": "IOS",
    limit: "3",
  })
).data;
if (Array.isArray(versions) && versions.length > 0) {
  for (const v of versions) {
    console.log(`App Store Version ${v.attributes.versionString}: ${v.attributes.appStoreState}`);
  }
}
