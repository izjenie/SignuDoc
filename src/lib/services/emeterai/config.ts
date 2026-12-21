import { readEnv, type EnvSource } from "../../utils/env.ts";

// Connection settings for Peruri's e-Meterai On-Cloud API.
//
// The whole stamping flow is plain HTTP against Peruri's cloud (upload,
// generate serial number, stamp, download), so nothing here needs a Docker
// adapter or a server of our own: a Vercel function can run it. The account
// must be provisioned by Peruri for the On-Cloud service for the upload and
// stamp steps to accept its login token.

export type EmeteraiEnvironment = "staging" | "production";

/**
 * When the e-Meterai is put on the document, relative to signing. Install-wide.
 * - before: stamp when the envelope is sent, so signers see a real meterai.
 * - after: stamp once everyone has signed (no quota spent if it never finishes).
 * - placeholder: show a clearly-marked placeholder box while signing, then
 *   stamp for real after everyone has signed.
 */
export type EmeteraiMode = "before" | "after" | "placeholder";

export const EMETERAI_MODES: readonly EmeteraiMode[] = [
  "before",
  "after",
  "placeholder",
];

export const DEFAULT_EMETERAI_MODE: EmeteraiMode = "after";

export type EmeteraiBaseUrls = {
  backend: string;
  fileUpload: string;
  stamp: string;
  stampV2: string;
};

const STAGING_BASE_URLS: EmeteraiBaseUrls = {
  backend: "https://backendservicestg.e-meterai.co.id",
  fileUpload: "https://fileuploadstg.e-meterai.co.id",
  stamp: "https://stampservicestg.e-meterai.co.id",
  stampV2: "https://stampv2stg.e-meterai.co.id",
};

const PRODUCTION_BASE_URLS: EmeteraiBaseUrls = {
  backend: "https://backendservice.e-meterai.co.id",
  fileUpload: "https://fileupload.e-meterai.co.id",
  stamp: "https://stampservice.e-meterai.co.id",
  stampV2: "https://stampv2.e-meterai.co.id",
};

export type EmeteraiConfig = {
  baseUrls: EmeteraiBaseUrls;
  /** Password of a protected source PDF; empty for ordinary documents. */
  docPassword: string;
  environment: EmeteraiEnvironment;
  mode: EmeteraiMode;
  password: string;
  user: string;
};

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function parseMode(value: string | undefined): EmeteraiMode {
  return value && (EMETERAI_MODES as readonly string[]).includes(value)
    ? (value as EmeteraiMode)
    : DEFAULT_EMETERAI_MODE;
}

/** True for one of the three modes. */
export function isEmeteraiMode(value: unknown): value is EmeteraiMode {
  return (
    typeof value === "string" &&
    (EMETERAI_MODES as readonly string[]).includes(value)
  );
}

/**
 * The mode an install starts with, before an administrator chooses one in
 * Settings: EMETERAI_MODE, or "after".
 */
export function readDefaultEmeteraiMode(
  env: EnvSource = process.env,
): EmeteraiMode {
  return parseMode(readEnv(env, "EMETERAI_MODE"));
}

function baseUrlsFor(
  environment: EmeteraiEnvironment,
  env: EnvSource,
): EmeteraiBaseUrls {
  const defaults =
    environment === "production" ? PRODUCTION_BASE_URLS : STAGING_BASE_URLS;

  // Each host can be overridden, so a new staging URL or a proxy needs no
  // code change.
  return {
    backend: trimSlash(
      readEnv(env, "EMETERAI_BASE_BACKEND") ?? defaults.backend,
    ),
    fileUpload: trimSlash(
      readEnv(env, "EMETERAI_BASE_FILEUPLOAD") ?? defaults.fileUpload,
    ),
    stamp: trimSlash(readEnv(env, "EMETERAI_BASE_STAMP") ?? defaults.stamp),
    stampV2: trimSlash(
      readEnv(env, "EMETERAI_BASE_STAMPV2") ?? defaults.stampV2,
    ),
  };
}

/**
 * The e-Meterai configuration, or null when it is not set up (no account
 * credentials). Callers treat null as "the feature is off".
 */
export function readEmeteraiConfig(
  env: EnvSource = process.env,
): EmeteraiConfig | null {
  const user = readEnv(env, "EMETERAI_USER");
  const password = readEnv(env, "EMETERAI_PASSWORD");

  if (!user || !password) {
    return null;
  }

  const environment: EmeteraiEnvironment =
    readEnv(env, "EMETERAI_ENV") === "production" ? "production" : "staging";

  return {
    baseUrls: baseUrlsFor(environment, env),
    docPassword: readEnv(env, "EMETERAI_DOCPASS") ?? "",
    environment,
    mode: parseMode(readEnv(env, "EMETERAI_MODE")),
    password,
    user,
  };
}

export function isEmeteraiEnabled(env: EnvSource = process.env): boolean {
  return readEmeteraiConfig(env) !== null;
}
